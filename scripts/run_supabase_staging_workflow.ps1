<#
.SYNOPSIS
  Secure interactive workflow for AI Career Advisor Supabase staging preparation.

.DESCRIPTION
  Supports three strictly separated modes:
    - verify-and-backup : (Read-only) Runs 0001-0003 baseline verification, takes
                          a local profiles backup in ACL-locked ./backups/, and
                          verifies backup integrity.
    - post-verify       : (Read-only) Runs post-migration security & data-integrity
                          verification against the latest local profiles backup.
    - audit-0009        : (Read-only) Audits effective anon/PUBLIC/inherited grants,
                          authenticated access, and private storage bucket config
                          at revision 0008_lock_cleanup_job_grants.
    - migrate           : (Mutating) Requires BOTH -ApproveMigration AND interactive
                          typing of 'APPLY 0004-0008'. Verifies backup integrity
                          first, runs `alembic upgrade 0008_lock_cleanup_job_grants`
                          with redacted logging, then runs post-migration verification.
    - migrate-0009      : (Mutating) Requires BOTH -ApproveMigration0009 AND interactive
                          typing of 'APPLY 0009'. Verifies backup and revision 0008,
                          runs `alembic upgrade 0009_revoke_anon_table_grants` with
                          redacted logging, then runs strict post-migration verification
                          (--require-zero-anon).
    - audit-and-migrate-0009 : Runs read-only audit-0009 first, stops if any check fails,
                               otherwise requests interactive 'APPLY 0009' confirmation,
                               applies 0009, and runs strict --require-zero-anon verification
                               using a single hidden DATABASE_URL entry.

  DATABASE_URL is always read via hidden Read-Host -AsSecureString, held only in
  process memory for the duration of the command, never written to disk/history,
  and cleared in a finally block.
#>

[CmdletBinding()]
param(
    [ValidateSet('verify-and-backup', 'post-verify', 'audit-0009', 'migrate', 'migrate-0009', 'audit-and-migrate-0009')]
    [string]$Step = 'verify-and-backup',
    [switch]$ApproveMigration,
    [switch]$ApproveMigration0009
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$PythonExe = Join-Path $RepoRoot '.venv\Scripts\python.exe'
$BackupsDir = Join-Path $RepoRoot 'backups'

if (-not (Test-Path $PythonExe)) {
    throw "Python virtualenv not found at $PythonExe."
}

function Protect-BackupsDirectory {
    New-Item -ItemType Directory -Force -Path $BackupsDir | Out-Null
    $account = "$env:USERDOMAIN\$env:USERNAME"
    & icacls $BackupsDir /inheritance:r /grant:r "${account}:(OI)(CI)F" /grant:r "SYSTEM:(OI)(CI)F" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to lock NTFS permissions on $BackupsDir."
    }
}

function Get-LatestBackupFile {
    Get-ChildItem -Path $BackupsDir -Filter 'profiles_*.backup.json' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
}

function Invoke-WithHiddenDatabaseUrl {
    param([scriptblock]$Action)

    $secure = Read-Host -AsSecureString "Enter Supabase Session Pooler DATABASE_URL (port 5432, ?sslmode=require; input hidden)"
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    $prevDbUrl = $env:DATABASE_URL
    $prevEcho = $env:DATABASE_ECHO
    try {
        $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
        if ([string]::IsNullOrWhiteSpace($plain)) {
            throw "DATABASE_URL was empty. Aborting."
        }
        $env:DATABASE_URL = $plain.Trim()
        $env:DATABASE_ECHO = 'false'
        & $Action
    }
    finally {
        if ($null -eq $prevDbUrl) {
            Remove-Item Env:\DATABASE_URL -ErrorAction SilentlyContinue
        } else {
            $env:DATABASE_URL = $prevDbUrl
        }
        if ($null -eq $prevEcho) {
            Remove-Item Env:\DATABASE_ECHO -ErrorAction SilentlyContinue
        } else {
            $env:DATABASE_ECHO = $prevEcho
        }
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        $plain = $null
        $secure = $null
    }
}

function Invoke-NativeCaptured {
    param(
        [scriptblock]$Command,
        [string]$LogPath,
        [switch]$Append
    )
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $Command 2>&1
        $exitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevEap
    }
    if ($Append) {
        $output | Tee-Object -FilePath $LogPath -Append | Out-Host
    } else {
        $output | Tee-Object -FilePath $LogPath | Out-Host
    }
    return $exitCode
}

Set-Location $RepoRoot
Protect-BackupsDirectory

if ($Step -eq 'verify-and-backup') {
    $baselineLog = Join-Path $BackupsDir 'baseline_0001_0003_latest.log'
    $backupLog = Join-Path $BackupsDir 'backup_profiles_latest.log'

    Invoke-WithHiddenDatabaseUrl {
        Write-Host "`n=== [1/3] Running read-only baseline verification (0001-0003) ===" -ForegroundColor Cyan
        $verifyExit = Invoke-NativeCaptured -LogPath $baselineLog -Command {
            & $PythonExe 'scripts\supabase_verify_0001_0003.py'
        }
        if ($verifyExit -ne 0) {
            throw "Baseline verification failed (exit $verifyExit). Backup skipped."
        }

        Write-Host "`n=== [2/3] Creating read-only local backup of public.profiles ===" -ForegroundColor Cyan
        $backupExit = Invoke-NativeCaptured -LogPath $backupLog -Command {
            & $PythonExe 'scripts\supabase_backup_profiles.py'
        }
        if ($backupExit -ne 0) {
            throw "Profiles backup failed (exit $backupExit)."
        }
    }

    Write-Host "`n=== [3/3] Verifying local backup integrity offline ===" -ForegroundColor Cyan
    $latest = Get-LatestBackupFile
    if (-not $latest) {
        throw "No backup JSON file found in $BackupsDir after backup."
    }
    $checkExit = Invoke-NativeCaptured -LogPath $backupLog -Append -Command {
        & $PythonExe 'scripts\supabase_backup_profiles.py' '--verify' $latest.FullName
    }
    if ($checkExit -ne 0) {
        throw "Backup integrity verification failed (exit $checkExit)."
    }

    Write-Host "`nDONE: Baseline verified and backup integrity passed. No migrations were executed." -ForegroundColor Green
    exit 0
}

if ($Step -eq 'post-verify') {
    $postLog = Join-Path $BackupsDir 'post_migration_latest.log'
    $latest = Get-LatestBackupFile

    Invoke-WithHiddenDatabaseUrl {
        Write-Host "`n=== Running read-only post-migration verification ===" -ForegroundColor Cyan
        $verifyArgs = @('scripts\supabase_post_migration_verify.py')
        if ($latest) {
            $verifyArgs += @('--backup-file', $latest.FullName)
        }
        $exitCode = Invoke-NativeCaptured -LogPath $postLog -Command {
            & $PythonExe @verifyArgs
        }
        if ($exitCode -ne 0) {
            throw "Post-migration verification failed (exit $exitCode)."
        }
    }

    Write-Host "`nDONE: Post-migration verification passed." -ForegroundColor Green
    exit 0
}

if ($Step -eq 'audit-0009') {
    $auditLog = Join-Path $BackupsDir 'audit_before_0009_latest.log'
    $latest = Get-LatestBackupFile

    Invoke-WithHiddenDatabaseUrl {
        Write-Host "`n=== Read-only audit: effective anon/PUBLIC privileges & storage bucket (at 0008) ===" -ForegroundColor Cyan
        $verifyArgs = @(
            'scripts\supabase_post_migration_verify.py',
            '--expected-revision', '0008_lock_cleanup_job_grants'
        )
        if ($latest) {
            $verifyArgs += @('--backup-file', $latest.FullName)
        }
        $exitCode = Invoke-NativeCaptured -LogPath $auditLog -Command {
            & $PythonExe @verifyArgs
        }
        if ($exitCode -ne 0) {
            throw "Pre-0009 read-only audit failed (exit $exitCode)."
        }
    }

    Write-Host "`nDONE: Pre-0009 audit complete. No migrations were executed." -ForegroundColor Green
    exit 0
}

if ($Step -eq 'audit-and-migrate-0009') {
    if (-not $ApproveMigration0009) {
        throw "Migration 0009 blocked: pass -ApproveMigration0009 ONLY after explicitly approving migration 0009."
    }

    $latest = Get-LatestBackupFile
    if (-not $latest) {
        throw "Migration 0009 blocked: no verified profiles backup found in $BackupsDir."
    }

    Write-Host "`nVerifying latest local profiles backup before pre-0009 audit..." -ForegroundColor Cyan
    & $PythonExe 'scripts\supabase_backup_profiles.py' '--verify' $latest.FullName
    if ($LASTEXITCODE -ne 0) {
        throw "Migration 0009 blocked: latest profiles backup failed integrity verification."
    }

    $auditLog = Join-Path $BackupsDir 'audit_before_0009_latest.log'
    $migrateLog = Join-Path $BackupsDir 'migration_0009_latest.log'
    $postLog = Join-Path $BackupsDir 'post_migration_0009_latest.log'
    $targetRevision = '0009_revoke_anon_table_grants'

    $redactedMigrate0009Py = @'
import os, subprocess, sys
from pathlib import Path
from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool
sys.path.insert(0, str(Path("scripts").resolve()))
from supabase_migration_preflight import redact_database_secrets, validate_database_url

EXPECTED_CURRENT = "0008_lock_cleanup_job_grants"
TARGET_REVISION = "0009_revoke_anon_table_grants"
raw_url = os.environ.get("DATABASE_URL", "")
try:
    normalized_url, summary = validate_database_url(raw_url)
except ValueError as exc:
    print(f"VALIDATION BLOCKED: {exc}")
    raise SystemExit(2)

engine = None
try:
    engine = create_engine(normalized_url, poolclass=NullPool, connect_args={"connect_timeout": 10})
    with engine.connect() as conn:
        ping = conn.execute(text("SELECT 1")).scalar_one()
        revs = [
            row[0]
            for row in conn.execute(
                text("SELECT version_num FROM public.alembic_version ORDER BY version_num")
            ).fetchall()
        ]
        print(f"Pre-migration SELECT 1: PASS (result={ping})")
        print(f"Pre-migration revision check: actual={revs} expected=[{EXPECTED_CURRENT}]")
        if revs != [EXPECTED_CURRENT]:
            print("ABORTED: Database is not at expected revision 0008_lock_cleanup_job_grants. No migration executed.")
            raise SystemExit(3)
except SystemExit:
    raise
except Exception as exc:
    print(
        redact_database_secrets(
            f"Pre-migration check FAILED ({type(exc).__name__}). No migration executed.",
            raw_url=raw_url,
            normalized_url=normalized_url,
        )
    )
    raise SystemExit(1)
finally:
    if engine is not None:
        engine.dispose()

env = os.environ.copy()
env["DATABASE_URL"] = normalized_url
env["DATABASE_ECHO"] = "false"
proc = subprocess.run(
    [sys.executable, "-m", "alembic", "upgrade", TARGET_REVISION],
    env=env,
    capture_output=True,
    text=True,
)
output = redact_database_secrets(
    (proc.stdout or "") + (proc.stderr or ""),
    raw_url=raw_url,
    normalized_url=normalized_url,
).strip()
if output:
    print(output)
if proc.returncode == 0:
    print(f"Alembic upgrade to {TARGET_REVISION} completed.")
raise SystemExit(proc.returncode)
'@

    Invoke-WithHiddenDatabaseUrl {
        Write-Host "`n=== [1/3] Running read-only pre-0009 audit (effective anon, PUBLIC, auth, storage bucket) ===" -ForegroundColor Cyan
        $auditExit = Invoke-NativeCaptured -LogPath $auditLog -Command {
            & $PythonExe 'scripts\supabase_post_migration_verify.py' '--expected-revision' '0008_lock_cleanup_job_grants' '--backup-file' $latest.FullName
        }
        if ($auditExit -ne 0) {
            throw "Pre-0009 audit FAILED (exit $auditExit). Migration 0009 was NOT executed."
        }

        Write-Host "`nPre-0009 audit passed with 0 failures. Review any [WARN] lines above before continuing." -ForegroundColor Yellow
        $confirm = Read-Host "Type exactly 'APPLY 0009' to revoke anon and PUBLIC table privileges on all 5 app tables"
        if ($confirm -cne 'APPLY 0009') {
            Write-Host "Cancelled. Migration 0009 was NOT executed." -ForegroundColor Yellow
            return
        }

        Write-Host "`n=== [2/3] Executing approved migration 0009 (revoke anon/PUBLIC privileges) ===" -ForegroundColor Cyan
        $migExit = Invoke-NativeCaptured -LogPath $migrateLog -Command {
            $redactedMigrate0009Py | & $PythonExe -
        }
        if ($migExit -ne 0) {
            throw "Migration 0009 failed (exit $migExit). PostgreSQL rolls back atomically."
        }

        Write-Host "`n=== [3/3] Running strict post-migration verification (--require-zero-anon) ===" -ForegroundColor Cyan
        $postExit = Invoke-NativeCaptured -LogPath $postLog -Command {
            & $PythonExe 'scripts\supabase_post_migration_verify.py' '--expected-revision' $targetRevision '--require-zero-anon' '--backup-file' $latest.FullName
        }
        if ($postExit -ne 0) {
            throw "Post-migration 0009 verification failed (exit $postExit)."
        }

        Write-Host "`nDONE: Migration 0009 applied and strict zero-anon + storage + integrity checks passed." -ForegroundColor Green
    }
    exit 0
}

if ($Step -eq 'migrate-0009') {
    if (-not $ApproveMigration0009) {
        throw "Migration 0009 blocked: pass -ApproveMigration0009 ONLY after explicitly approving migration 0009."
    }

    $latest = Get-LatestBackupFile
    if (-not $latest) {
        throw "Migration 0009 blocked: no verified profiles backup found in $BackupsDir."
    }

    Write-Host "`nVerifying latest local profiles backup before applying migration 0009..." -ForegroundColor Cyan
    & $PythonExe 'scripts\supabase_backup_profiles.py' '--verify' $latest.FullName
    if ($LASTEXITCODE -ne 0) {
        throw "Migration 0009 blocked: latest profiles backup failed integrity verification."
    }

    $confirm = Read-Host "Type exactly 'APPLY 0009' to revoke anon and PUBLIC table privileges on all 5 app tables"
    if ($confirm -cne 'APPLY 0009') {
        Write-Host "Cancelled. Migration 0009 was NOT executed." -ForegroundColor Yellow
        exit 0
    }

    $migrateLog = Join-Path $BackupsDir 'migration_0009_latest.log'
    $postLog = Join-Path $BackupsDir 'post_migration_0009_latest.log'
    $targetRevision = '0009_revoke_anon_table_grants'

    $redactedMigrate0009Py = @'
import os, subprocess, sys
from pathlib import Path
from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool
sys.path.insert(0, str(Path("scripts").resolve()))
from supabase_migration_preflight import redact_database_secrets, validate_database_url

EXPECTED_CURRENT = "0008_lock_cleanup_job_grants"
TARGET_REVISION = "0009_revoke_anon_table_grants"
raw_url = os.environ.get("DATABASE_URL", "")
try:
    normalized_url, summary = validate_database_url(raw_url)
except ValueError as exc:
    print(f"VALIDATION BLOCKED: {exc}")
    raise SystemExit(2)

print(
    f"URL validation: PASS (driver={summary['driver']}, port={summary['port']}, "
    f"sslmode={summary['sslmode']}, database={summary['database']})"
)

engine = None
try:
    engine = create_engine(normalized_url, poolclass=NullPool, connect_args={"connect_timeout": 10})
    with engine.connect() as conn:
        ping = conn.execute(text("SELECT 1")).scalar_one()
        revs = [
            row[0]
            for row in conn.execute(
                text("SELECT version_num FROM public.alembic_version ORDER BY version_num")
            ).fetchall()
        ]
        print(f"Pre-migration SELECT 1: PASS (result={ping})")
        print(f"Pre-migration revision check: actual={revs} expected=[{EXPECTED_CURRENT}]")
        if revs != [EXPECTED_CURRENT]:
            print("ABORTED: Database is not at expected revision 0008_lock_cleanup_job_grants. No migration executed.")
            raise SystemExit(3)
except SystemExit:
    raise
except Exception as exc:
    print(
        redact_database_secrets(
            f"Pre-migration check FAILED ({type(exc).__name__}). No migration executed.",
            raw_url=raw_url,
            normalized_url=normalized_url,
        )
    )
    raise SystemExit(1)
finally:
    if engine is not None:
        engine.dispose()

env = os.environ.copy()
env["DATABASE_URL"] = normalized_url
env["DATABASE_ECHO"] = "false"
proc = subprocess.run(
    [sys.executable, "-m", "alembic", "upgrade", TARGET_REVISION],
    env=env,
    capture_output=True,
    text=True,
)
output = redact_database_secrets(
    (proc.stdout or "") + (proc.stderr or ""),
    raw_url=raw_url,
    normalized_url=normalized_url,
).strip()
if output:
    print(output)
if proc.returncode == 0:
    print(f"Alembic upgrade to {TARGET_REVISION} completed.")
raise SystemExit(proc.returncode)
'@

    Invoke-WithHiddenDatabaseUrl {
        Write-Host "`n=== [1/2] Executing approved migration 0009 (revoke anon/PUBLIC privileges) ===" -ForegroundColor Cyan
        $migExit = Invoke-NativeCaptured -LogPath $migrateLog -Command {
            $redactedMigrate0009Py | & $PythonExe -
        }
        if ($migExit -ne 0) {
            throw "Migration 0009 failed (exit $migExit). PostgreSQL rolls back atomically."
        }

        Write-Host "`n=== [2/2] Running strict post-migration verification (--require-zero-anon) ===" -ForegroundColor Cyan
        $postExit = Invoke-NativeCaptured -LogPath $postLog -Command {
            & $PythonExe 'scripts\supabase_post_migration_verify.py' '--expected-revision' $targetRevision '--require-zero-anon' '--backup-file' $latest.FullName
        }
        if ($postExit -ne 0) {
            throw "Post-migration 0009 verification failed (exit $postExit)."
        }
    }

    Write-Host "`nDONE: Migration 0009 applied and strict zero-anon + storage + integrity checks passed." -ForegroundColor Green
    exit 0
}

if ($Step -eq 'migrate') {
    if (-not $ApproveMigration) {
        throw "Migration blocked: pass -ApproveMigration ONLY after explicitly approving migrations 0004-0008."
    }

    $latest = Get-LatestBackupFile
    if (-not $latest) {
        throw "Migration blocked: run '-Step verify-and-backup' first so a verified profiles backup exists."
    }

    Write-Host "`nVerifying latest local profiles backup before migrating..." -ForegroundColor Cyan
    & $PythonExe 'scripts\supabase_backup_profiles.py' '--verify' $latest.FullName
    if ($LASTEXITCODE -ne 0) {
        throw "Migration blocked: latest profiles backup failed integrity verification."
    }

    $confirm = Read-Host "Type exactly 'APPLY 0004-0008' to execute Alembic upgrade 0008_lock_cleanup_job_grants on Supabase (0009 will NOT run)"
    if ($confirm -cne 'APPLY 0004-0008') {
        Write-Host "Cancelled. No migrations were executed." -ForegroundColor Yellow
        exit 0
    }

    $migrateLog = Join-Path $BackupsDir 'migration_0004_0008_latest.log'
    $postLog = Join-Path $BackupsDir 'post_migration_latest.log'
    $targetRevision = '0008_lock_cleanup_job_grants'

    $redactedMigratePy = @'
import os, subprocess, sys
from pathlib import Path
from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool
sys.path.insert(0, str(Path("scripts").resolve()))
from supabase_migration_preflight import redact_database_secrets, validate_database_url

EXPECTED_CURRENT = "0003_auth_grants"
TARGET_REVISION = "0008_lock_cleanup_job_grants"
raw_url = os.environ.get("DATABASE_URL", "")
try:
    normalized_url, summary = validate_database_url(raw_url)
except ValueError as exc:
    print(f"VALIDATION BLOCKED: {exc}")
    raise SystemExit(2)

print(
    f"URL validation: PASS (driver={summary['driver']}, port={summary['port']}, "
    f"sslmode={summary['sslmode']}, database={summary['database']})"
)

engine = None
try:
    engine = create_engine(normalized_url, poolclass=NullPool, connect_args={"connect_timeout": 10})
    with engine.connect() as conn:
        ping = conn.execute(text("SELECT 1")).scalar_one()
        revs = [
            row[0]
            for row in conn.execute(
                text("SELECT version_num FROM public.alembic_version ORDER BY version_num")
            ).fetchall()
        ]
        print(f"Pre-migration SELECT 1: PASS (result={ping})")
        print(f"Pre-migration revision check: actual={revs} expected=[{EXPECTED_CURRENT}]")
        if revs != [EXPECTED_CURRENT]:
            print("ABORTED: Database is not at expected revision 0003_auth_grants. No migration executed.")
            raise SystemExit(3)
except SystemExit:
    raise
except Exception as exc:
    print(
        redact_database_secrets(
            f"Pre-migration check FAILED ({type(exc).__name__}). No migration executed.",
            raw_url=raw_url,
            normalized_url=normalized_url,
        )
    )
    raise SystemExit(1)
finally:
    if engine is not None:
        engine.dispose()

env = os.environ.copy()
env["DATABASE_URL"] = normalized_url
env["DATABASE_ECHO"] = "false"
proc = subprocess.run(
    [sys.executable, "-m", "alembic", "upgrade", TARGET_REVISION],
    env=env,
    capture_output=True,
    text=True,
)
output = redact_database_secrets(
    (proc.stdout or "") + (proc.stderr or ""),
    raw_url=raw_url,
    normalized_url=normalized_url,
).strip()
if output:
    print(output)
if proc.returncode == 0:
    print(f"Alembic upgrade to {TARGET_REVISION} completed (0009 was NOT executed).")
raise SystemExit(proc.returncode)
'@

    Invoke-WithHiddenDatabaseUrl {
        Write-Host "`n=== [1/2] Executing approved Alembic upgrade $targetRevision (0004-0008 only) ===" -ForegroundColor Cyan
        $migExit = Invoke-NativeCaptured -LogPath $migrateLog -Command {
            $redactedMigratePy | & $PythonExe -
        }
        if ($migExit -ne 0) {
            throw "Migration failed (exit $migExit). PostgreSQL rolls back atomically; do NOT run alembic stamp."
        }

        Write-Host "`n=== [2/2] Running post-migration verification against $targetRevision ===" -ForegroundColor Cyan
        $postExit = Invoke-NativeCaptured -LogPath $postLog -Command {
            & $PythonExe 'scripts\supabase_post_migration_verify.py' '--expected-revision' $targetRevision '--backup-file' $latest.FullName
        }
        if ($postExit -ne 0) {
            throw "Post-migration verification failed (exit $postExit)."
        }
    }

    Write-Host "`nDONE: Migrations 0004-0008 applied and post-migration checks passed. Migration 0009 was NOT executed." -ForegroundColor Green
    exit 0
}

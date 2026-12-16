/**
 * Typed FastAPI API contract helpers and response normalizers.
 *
 * Keeps frontend components aligned with:
 * - backend/api/v1/resumes.py (Phase 4B/4C authenticated resume & AI endpoints)
 * - backend/routes/upload.py & backend/routes/analysis.py (anonymous Phase 3 endpoints)
 * - backend/routes/jdxr.py & backend/services/jdxr_session_service.py (JDxR session API)
 */

import type { JobMatchAnalysis } from '@/components/job-match-panel';

export interface ResumeSummaryRecord {
  id: string;
  filename: string;
  file_type?: string;
  file_size_bytes?: number;
  is_active?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface ResumeDetailRecord extends ResumeSummaryRecord {
  analysis: Record<string, unknown> | null;
}

export interface AuthenticatedUploadResponse {
  success?: boolean;
  message?: string;
  file_id?: string;
  resume?: ResumeSummaryRecord;
  analysis?: Record<string, unknown>;
}

export interface AnonymousUploadResponse {
  success?: boolean;
  message?: string;
  file_id?: string;
  analysis?: Record<string, unknown>;
}

export interface SkillProgressItem {
  name: string;
  score: number;
}

export interface RoleMatchItem {
  title: string;
  match: number;
  summary?: string;
}

export interface NormalizedAnalysis {
  resumeId?: string;
  fileId?: string;
  filename?: string;
  score: number | null;
  roleAlignment?: string;
  skillsCount: number;
  skills: string[];
  skillProgress: SkillProgressItem[];
  roleMatches: RoleMatchItem[];
  highlights: string[];
  nextActions: string[];
  summary?: string;
  raw?: Record<string, unknown>;
}

export interface NormalizedAIGuidance {
  status: string;
  summary?: string;
  strengths: string[];
  gaps: string[];
  actionPlan: string[];
  confidenceNotes: string[];
  notice?: string;
}

export interface NormalizedBulletSuggestion {
  title?: string;
  original?: string;
  improved?: string;
  rationale?: string;
  category?: string;
  priority?: string;
  actionType?: string;
  factStatus?: string;
}

export interface NormalizedAIImprovements {
  status: string;
  summary?: string;
  suggestions: NormalizedBulletSuggestion[];
  sectionFeedback: Array<{ section?: string; feedback?: string; suggestions?: string[] }>;
  generalRecommendations: string[];
  confidenceNotes: string[];
  notice?: string;
}

export function sanitizeAnalysisForStorage(
  payload: Record<string, unknown>
): Record<string, unknown> {
  const {
    raw_text,
    extracted_text,
    full_text,
    parsed_resume,
    ...rest
  } = payload;
  void raw_text;
  void extracted_text;
  void full_text;
  void parsed_resume;
  return rest;
}

/**
 * Select the active resume from GET /api/v1/resumes, falling back to the latest entry.
 */
export function selectActiveResume(
  resumes: ResumeSummaryRecord[]
): ResumeSummaryRecord | null {
  if (!Array.isArray(resumes) || resumes.length === 0) return null;
  const active = resumes.find((item) => item && item.is_active === true);
  return active ?? resumes[0] ?? null;
}

/**
 * Normalize POST /api/v1/resumes response into clean metadata + deterministic analysis.
 */
export function unwrapAuthenticatedUpload(
  payload: AuthenticatedUploadResponse,
  fallbackFilename?: string
): {
  resumeId: string | undefined;
  filename: string | undefined;
  analysis: Record<string, unknown>;
} {
  const rawAnalysis =
    payload.analysis && typeof payload.analysis === 'object' ? payload.analysis : {};
  const meta =
    rawAnalysis.metadata && typeof rawAnalysis.metadata === 'object'
      ? (rawAnalysis.metadata as Record<string, unknown>)
      : {};
  const resumeId =
    payload.resume?.id ||
    payload.file_id ||
    (typeof meta.file_id === 'string' ? meta.file_id : undefined);
  const filename =
    payload.resume?.filename ||
    (typeof meta.filename === 'string' ? meta.filename : undefined) ||
    fallbackFilename;

  return {
    resumeId,
    filename,
    analysis: sanitizeAnalysisForStorage(rawAnalysis),
  };
}

/**
 * Normalize POST /api/upload (anonymous) response into file_id + unwrapped deterministic analysis.
 */
export function unwrapAnonymousUpload(
  payload: AnonymousUploadResponse,
  fallbackFilename?: string
): {
  fileId: string | undefined;
  filename: string | undefined;
  analysis: Record<string, unknown>;
} {
  const rawAnalysis =
    payload.analysis && typeof payload.analysis === 'object' ? payload.analysis : {};
  const meta =
    rawAnalysis.metadata && typeof rawAnalysis.metadata === 'object'
      ? (rawAnalysis.metadata as Record<string, unknown>)
      : {};
  const fileId =
    payload.file_id || (typeof meta.file_id === 'string' ? meta.file_id : undefined);
  const filename =
    (typeof meta.filename === 'string' ? meta.filename : undefined) || fallbackFilename;

  return {
    fileId,
    filename,
    analysis: sanitizeAnalysisForStorage(rawAnalysis),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      const rec = asRecord(item);
      if (!rec) return '';
      const text = rec.text ?? rec.title ?? rec.action ?? rec.description ?? rec.skill;
      return typeof text === 'string' ? text.trim() : '';
    })
    .filter((entry) => entry.length > 0);
}

/**
 * Normalize either the canonical FastAPI AnalysisService payload
 * (`overall_insights.fit_score`, `skill_strengths`, `role_matches`, `next_actions`, `metadata`)
 * or a legacy flat payload into a single UI-ready structure.
 */
export function normalizeDeterministicAnalysis(
  input: Record<string, unknown> | null | undefined,
  overrides: { resumeId?: string; fileId?: string; filename?: string } = {}
): NormalizedAnalysis | null {
  if (!input || typeof input !== 'object') return null;

  // Unwrap accidental `{ analysis: {...} }` wrappers safely
  const unwrapped =
    asRecord(input.analysis) && !input.overall_insights && !input.role_matches
      ? (input.analysis as Record<string, unknown>)
      : input;

  const overallInsights = asRecord(unwrapped.overall_insights);
  const metrics = asRecord(unwrapped.metrics);
  const candidateInfo = asRecord(unwrapped.candidate_info);
  const metadata = asRecord(unwrapped.metadata);

  const rawScore =
    typeof overallInsights?.fit_score === 'number'
      ? overallInsights.fit_score
      : typeof unwrapped.overall_score === 'number'
        ? unwrapped.overall_score
        : typeof unwrapped.score === 'number'
          ? unwrapped.score
          : null;
  const score = rawScore !== null && !Number.isNaN(rawScore) ? Math.round(rawScore) : null;

  const skillProgress: SkillProgressItem[] = [];
  const rawProgress = Array.isArray(unwrapped.skill_strengths)
    ? unwrapped.skill_strengths
    : Array.isArray(unwrapped.skill_progress)
      ? unwrapped.skill_progress
      : [];

  for (const item of rawProgress) {
    const rec = asRecord(item);
    if (!rec) continue;
    const name =
      (typeof rec.name === 'string' && rec.name.trim()) ||
      (typeof rec.skill === 'string' && rec.skill.trim()) ||
      (typeof rec.category === 'string' && rec.category.trim()) ||
      '';
    const rawPct =
      typeof rec.score === 'number'
        ? rec.score
        : typeof rec.proficiency === 'number'
          ? rec.proficiency
          : typeof rec.level === 'number'
            ? rec.level
            : null;
    if (name && rawPct !== null && !Number.isNaN(rawPct)) {
      skillProgress.push({
        name,
        score: Math.min(100, Math.max(0, Math.round(rawPct))),
      });
    }
  }

  let skills = asStringArray(unwrapped.skills);
  if (skills.length === 0) {
    skills = asStringArray(unwrapped.extracted_skills);
  }
  if (skills.length === 0 && skillProgress.length > 0) {
    skills = skillProgress.map((item) => item.name);
  }

  const skillsCount =
    typeof candidateInfo?.skills_count === 'number'
      ? candidateInfo.skills_count
      : skills.length;

  const roleMatches: RoleMatchItem[] = [];
  const rawRoles = Array.isArray(unwrapped.role_matches)
    ? unwrapped.role_matches
    : Array.isArray(unwrapped.recommended_roles)
      ? unwrapped.recommended_roles
      : [];

  for (const entry of rawRoles) {
    if (typeof entry === 'string' && entry.trim()) {
      roleMatches.push({ title: entry.trim(), match: 0 });
      continue;
    }
    const rec = asRecord(entry);
    if (!rec) continue;
    const title =
      (typeof rec.title === 'string' && rec.title.trim()) ||
      (typeof rec.role === 'string' && rec.role.trim()) ||
      '';
    if (!title) continue;
    const rawMatch =
      typeof rec.match === 'number'
        ? rec.match
        : typeof rec.score === 'number'
          ? rec.score
          : 0;
    const summary =
      typeof rec.summary === 'string'
        ? rec.summary
        : typeof rec.description === 'string'
          ? rec.description
          : undefined;
    roleMatches.push({
      title,
      match: Math.min(100, Math.max(0, Math.round(rawMatch))),
      summary,
    });
  }

  let highlights = asStringArray(overallInsights?.highlights);
  if (highlights.length === 0) {
    highlights = asStringArray(unwrapped.highlights);
  }
  if (highlights.length === 0) {
    highlights = asStringArray(unwrapped.strengths);
  }

  let nextActions = asStringArray(unwrapped.next_actions);
  if (nextActions.length === 0) {
    nextActions = asStringArray(unwrapped.recommendations);
  }

  const filename =
    overrides.filename ||
    (typeof unwrapped.filename === 'string' && unwrapped.filename) ||
    (typeof unwrapped.original_filename === 'string' && unwrapped.original_filename) ||
    (typeof metadata?.filename === 'string' && metadata.filename) ||
    undefined;

  const resumeId =
    overrides.resumeId ||
    (typeof unwrapped.resumeId === 'string' ? unwrapped.resumeId : undefined);

  const fileId =
    overrides.fileId ||
    (typeof unwrapped.fileId === 'string' ? unwrapped.fileId : undefined) ||
    (typeof metadata?.file_id === 'string' ? metadata.file_id : undefined);

  const summary = typeof unwrapped.summary === 'string' ? unwrapped.summary : undefined;
  const roleAlignment =
    typeof metrics?.role_alignment === 'string' ? metrics.role_alignment : undefined;

  return {
    resumeId,
    fileId,
    filename,
    score,
    roleAlignment,
    skillsCount,
    skills,
    skillProgress,
    roleMatches,
    highlights,
    nextActions,
    summary,
    raw: unwrapped,
  };
}

/**
 * Authenticated AI request payloads matching backend/api/v1/resumes.py Pydantic models
 * (both use ConfigDict(extra="forbid")).
 */
export function buildAuthenticatedAiGuidancePayload(targetJobDescription?: string): {
  task: 'resume_career_guidance';
  target_job_description?: string;
} {
  const trimmed = (targetJobDescription || '').trim();
  if (trimmed) {
    return {
      task: 'resume_career_guidance',
      target_job_description: trimmed,
    };
  }
  return { task: 'resume_career_guidance' };
}

export function buildAuthenticatedAiImprovementsPayload(targetJobDescription?: string): {
  target_job_description?: string;
} {
  const trimmed = (targetJobDescription || '').trim();
  return trimmed ? { target_job_description: trimmed } : {};
}

/**
 * Anonymous Phase 3 AI endpoints matching backend/routes/analysis.py.
 */
export function buildAnonymousAiGuidanceRequest(apiBaseUrl: string, fileId: string): {
  url: string;
  body: { task: 'resume_career_guidance' };
} {
  return {
    url: `${apiBaseUrl}/api/analysis/ai?file_id=${encodeURIComponent(fileId)}`,
    body: { task: 'resume_career_guidance' },
  };
}

export function buildAnonymousAiImprovementsUrl(apiBaseUrl: string, fileId: string): string {
  return `${apiBaseUrl}/api/analysis/ai/improvements?file_id=${encodeURIComponent(fileId)}`;
}

function aiStatusNotice(status: string, reason?: string): string | undefined {
  if (reason && reason.trim()) return reason.trim();
  switch (status) {
    case 'disabled':
      return 'Optional AI guidance is currently disabled on the backend. Your deterministic analysis remains complete and authoritative.';
    case 'unavailable':
      return 'The AI guidance provider is temporarily unavailable. Please try again later.';
    case 'grounding_failed':
      return 'AI output did not pass evidence-grounding validation and was withheld to protect accuracy.';
    case 'abstained':
      return 'There was insufficient verified evidence to generate additional AI guidance for this document.';
    case 'invalid':
      return 'AI output did not match the required structured response contract and was withheld.';
    default:
      return undefined;
  }
}

export function normalizeAiGuidanceResponse(payload: unknown): NormalizedAIGuidance {
  const root = asRecord(payload) || {};
  const aiStatus =
    typeof root.ai_status === 'string'
      ? root.ai_status
      : typeof root.status === 'string'
        ? root.status
        : 'complete';
  const ai = asRecord(root.ai) || root;

  const summary =
    (typeof ai.summary === 'string' && ai.summary.trim()) ||
    (typeof ai.executive_summary === 'string' && ai.executive_summary.trim()) ||
    (typeof ai.career_summary === 'string' && ai.career_summary.trim()) ||
    undefined;

  const strengths = asStringArray(ai.strengths);
  const gaps = [
    ...asStringArray(ai.priority_gaps),
    ...asStringArray(ai.skill_gaps),
    ...asStringArray(ai.gaps),
  ];

  const actionPlan = [
    ...asStringArray(ai.learning_actions),
    ...asStringArray(ai.resume_actions),
    ...asStringArray(ai.interview_actions),
    ...asStringArray(ai.action_plan),
    ...asStringArray(ai.next_steps),
  ];

  const confidenceNotes = asStringArray(ai.confidence_notes);
  const refusal =
    typeof ai.refusal_or_abstention_reason === 'string'
      ? ai.refusal_or_abstention_reason
      : undefined;

  const notice = aiStatus !== 'complete' ? aiStatusNotice(aiStatus, refusal) : undefined;

  return {
    status: aiStatus,
    summary,
    strengths,
    gaps,
    actionPlan,
    confidenceNotes,
    notice,
  };
}

export function normalizeAiImprovementsResponse(payload: unknown): NormalizedAIImprovements {
  const root = asRecord(payload) || {};
  const aiStatus =
    typeof root.ai_status === 'string'
      ? root.ai_status
      : typeof root.status === 'string'
        ? root.status
        : 'complete';
  const ai = asRecord(root.ai) || root;

  const summary =
    typeof ai.summary === 'string' && ai.summary.trim() ? ai.summary.trim() : undefined;

  const rawItems = Array.isArray(ai.improvements)
    ? ai.improvements
    : Array.isArray(ai.bullet_improvements)
      ? ai.bullet_improvements
      : Array.isArray(ai.bullet_rewrites)
        ? ai.bullet_rewrites
        : Array.isArray(ai.rewrites)
          ? ai.rewrites
          : [];

  const suggestions: NormalizedBulletSuggestion[] = [];
  for (const item of rawItems) {
    const rec = asRecord(item);
    if (!rec) continue;
    suggestions.push({
      title: typeof rec.title === 'string' ? rec.title : undefined,
      original:
        typeof rec.original === 'string'
          ? rec.original
          : typeof rec.problem === 'string'
            ? rec.problem
            : undefined,
      improved:
        typeof rec.improved === 'string'
          ? rec.improved
          : typeof rec.recommendation === 'string'
            ? rec.recommendation
            : typeof rec.suggestion === 'string'
              ? rec.suggestion
              : undefined,
      rationale:
        typeof rec.rationale === 'string'
          ? rec.rationale
          : typeof rec.reason === 'string'
            ? rec.reason
            : undefined,
      category: typeof rec.category === 'string' ? rec.category : undefined,
      priority: typeof rec.priority === 'string' ? rec.priority : undefined,
      actionType: typeof rec.action_type === 'string' ? rec.action_type : undefined,
      factStatus: typeof rec.fact_status === 'string' ? rec.fact_status : undefined,
    });
  }

  const sectionFeedback = Array.isArray(ai.section_feedback)
    ? (ai.section_feedback as Array<{ section?: string; feedback?: string; suggestions?: string[] }>)
    : [];

  const generalRecommendations = [
    ...asStringArray(ai.general_recommendations),
    ...asStringArray(ai.recommendations),
    ...asStringArray(ai.resume_actions),
  ];

  const confidenceNotes = asStringArray(ai.confidence_notes);
  const refusal =
    typeof ai.refusal_or_abstention_reason === 'string'
      ? ai.refusal_or_abstention_reason
      : undefined;

  const notice = aiStatus !== 'complete' ? aiStatusNotice(aiStatus, refusal) : undefined;

  return {
    status: aiStatus,
    summary,
    suggestions,
    sectionFeedback,
    generalRecommendations,
    confidenceNotes,
    notice,
  };
}

/**
 * JDxR session contract helpers matching backend/routes/jdxr.py.
 */
export function extractJdxrSessionId(payload: unknown): string | null {
  const root = asRecord(payload);
  if (!root) return null;
  const session = asRecord(root.session);
  if (session && typeof session.session_id === 'string' && session.session_id.trim()) {
    return session.session_id.trim();
  }
  if (typeof root.session_id === 'string' && root.session_id.trim()) {
    return root.session_id.trim();
  }
  return null;
}

export function buildJdxrEndpoints(apiBaseUrl: string, sessionId: string) {
  const encodedId = encodeURIComponent(sessionId);
  return {
    jd: `${apiBaseUrl}/api/jdxr/session/${encodedId}/jd`,
    resume: `${apiBaseUrl}/api/jdxr/session/${encodedId}/resume`,
    analyze: `${apiBaseUrl}/api/jdxr/session/${encodedId}/analyze`,
    ai: `${apiBaseUrl}/api/jdxr/session/${encodedId}/ai`,
    aiImprovements: `${apiBaseUrl}/api/jdxr/session/${encodedId}/ai/improvements`,
  };
}

function extractSkillLabels(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  return items
    .map((entry) => {
      if (typeof entry === 'string') return entry.trim();
      const rec = asRecord(entry);
      if (!rec) return '';
      const label = rec.skill ?? rec.name ?? rec.requirement ?? rec.text;
      return typeof label === 'string' ? label.trim() : '';
    })
    .filter((value) => value.length > 0);
}

/**
 * Normalize POST /api/jdxr/session/{session_id}/analyze (`{ success, session, job, match }`)
 * into the `JobMatchAnalysis` structure rendered by JobMatchResults.
 */
export function normalizeJdxrAnalyzeResponse(payload: unknown): JobMatchAnalysis {
  const root = asRecord(payload) || {};
  const job = asRecord(root.job);
  const match = asRecord(root.match) || asRecord(root.analysis) || root;

  const overallScore =
    typeof match.score === 'number'
      ? match.score
      : typeof match.overall_score === 'number'
        ? match.overall_score
        : typeof match.match_percentage === 'number'
          ? match.match_percentage
          : 0;

  const requiredSkills = asRecord(match.required_skills);
  const preferredSkills = asRecord(match.preferred_skills);
  const experienceAlignment = asRecord(match.experience_alignment);
  const educationAlignment = asRecord(match.education_alignment);
  const projectAlignment = asRecord(match.project_alignment);

  const matchedSkills = Array.from(
    new Set([
      ...extractSkillLabels(requiredSkills?.matched),
      ...extractSkillLabels(preferredSkills?.matched),
      ...extractSkillLabels(match.matched_skills),
    ])
  );

  const missingSkills = Array.from(
    new Set([
      ...extractSkillLabels(requiredSkills?.missing),
      ...extractSkillLabels(requiredSkills?.partial),
      ...extractSkillLabels(preferredSkills?.missing),
      ...extractSkillLabels(match.missing_skills),
    ])
  );

  const strengths = [
    ...asStringArray(match.strengths),
    ...asStringArray(match.resume_alignment),
  ];

  const criticalGaps = asStringArray(match.critical_gaps);
  const recommendations = [
    ...asStringArray(match.recommendations),
    ...criticalGaps,
  ];

  const breakdown: NonNullable<JobMatchAnalysis['score_breakdown']> = {};
  if (typeof requiredSkills?.score === 'number') {
    breakdown.required_skills = requiredSkills.score;
  }
  if (typeof preferredSkills?.score === 'number') {
    breakdown.preferred_skills = preferredSkills.score;
  }
  if (typeof experienceAlignment?.score === 'number') {
    breakdown.experience = experienceAlignment.score;
  }
  if (typeof projectAlignment?.score === 'number') {
    breakdown.semantic_similarity = projectAlignment.score;
  } else if (typeof educationAlignment?.score === 'number') {
    breakdown.semantic_similarity = educationAlignment.score;
  }

  const existingBreakdown = asRecord(match.score_breakdown);
  if (existingBreakdown) {
    for (const [key, val] of Object.entries(existingBreakdown)) {
      if (typeof val === 'number') {
        breakdown[key] = val;
      }
    }
  }

  const jobTitle =
    (typeof job?.job_title === 'string' && job.job_title.trim()) ||
    (typeof match.job_title === 'string' && match.job_title.trim()) ||
    undefined;

  const readiness = typeof match.readiness === 'string' ? match.readiness : undefined;
  const summary =
    (typeof match.summary === 'string' && match.summary.trim()) ||
    (readiness ? `Deterministic readiness level: ${readiness}.` : undefined);

  return {
    overall_score: overallScore,
    job_title: jobTitle,
    summary,
    matched_skills: matchedSkills,
    missing_skills: missingSkills,
    strengths: Array.from(new Set(strengths)),
    gaps: criticalGaps,
    recommendations: Array.from(new Set(recommendations)),
    score_breakdown: Object.keys(breakdown).length > 0 ? breakdown : undefined,
  };
}

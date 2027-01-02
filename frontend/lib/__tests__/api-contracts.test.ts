import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_API_TIMEOUT_MS,
  ApiConfigError,
  RequestCancelledError,
  RequestTimeoutError,
  STANDARD_API_TIMEOUT_MS,
  extractApiErrorMessage,
  fetchJsonWithTimeout,
  fetchWithTimeout,
  resolveApiBaseUrl,
} from '../api/api-config';
import {
  ALLOWED_APPLICATION_TRANSITIONS,
  APPLICATION_STATUS_META,
  APPLICATION_STATUS_ORDER,
  buildAnonymousAiGuidanceRequest,
  buildAnonymousAiImprovementsUrl,
  buildApplicationAiPayload,
  buildApplicationMatchPayload,
  buildApplicationsQueryString,
  buildAuthenticatedAiGuidancePayload,
  buildAuthenticatedAiImprovementsPayload,
  buildJdxrEndpoints,
  extractJdxrSessionId,
  findDuplicateApplication,
  getAllowedNextStatuses,
  isDuplicateApplication,
  normalizeAiGuidanceResponse,
  normalizeAiImprovementsResponse,
  normalizeApplicationMatchData,
  normalizeDeterministicAnalysis,
  normalizeJdxrAnalyzeResponse,
  resolveResumeLabel,
  selectActiveResume,
  unwrapAnonymousUpload,
  unwrapAuthenticatedUpload,
} from '../api/contracts';

test('resolveApiBaseUrl defaults to http://localhost:5000 in development', () => {
  assert.equal(
    resolveApiBaseUrl({ envUrl: '', nodeEnv: 'development' }),
    'http://localhost:5000'
  );
  assert.equal(
    resolveApiBaseUrl({ envUrl: 'http://localhost:8000/', nodeEnv: 'development' }),
    'http://localhost:8000'
  );
});

test('resolveApiBaseUrl requires explicit HTTPS non-localhost URL in production', () => {
  assert.throws(
    () => resolveApiBaseUrl({ envUrl: '', nodeEnv: 'production' }),
    ApiConfigError
  );
  assert.throws(
    () => resolveApiBaseUrl({ envUrl: 'http://api.example.com', nodeEnv: 'production' }),
    ApiConfigError
  );
  assert.throws(
    () => resolveApiBaseUrl({ envUrl: 'https://localhost:5000', nodeEnv: 'production' }),
    ApiConfigError
  );
  assert.throws(
    () => resolveApiBaseUrl({ envUrl: 'https://127.0.0.1:5000', nodeEnv: 'production' }),
    ApiConfigError
  );
  assert.throws(
    () => resolveApiBaseUrl({ envUrl: 'not-a-url', nodeEnv: 'production' }),
    ApiConfigError
  );
  assert.equal(
    resolveApiBaseUrl({ envUrl: 'https://api.aicareeradvisor.example.com///', nodeEnv: 'production' }),
    'https://api.aicareeradvisor.example.com'
  );
});

test('extractApiErrorMessage supports FastAPI detail and structured message payloads', () => {
  assert.equal(
    extractApiErrorMessage({ message: 'Structured failure' }, 'Fallback'),
    'Structured failure'
  );
  assert.equal(
    extractApiErrorMessage({ detail: 'Database deletion failed. Please try again.' }, 'Fallback'),
    'Database deletion failed. Please try again.'
  );
  assert.equal(
    extractApiErrorMessage(
      { detail: [{ msg: 'Value error, Job URL must use http:// or https://.' }] },
      'Fallback'
    ),
    'Job URL must use http:// or https://.'
  );
  assert.equal(extractApiErrorMessage(null, 'Fallback'), 'Fallback');
});

test('JDxR session ID extraction and endpoint builders match backend/routes/jdxr.py', () => {
  assert.equal(
    extractJdxrSessionId({
      success: true,
      session: { session_id: 'sess-1234', status: 'created' },
    }),
    'sess-1234'
  );
  assert.equal(extractJdxrSessionId({ session_id: 'legacy-id' }), 'legacy-id');
  assert.equal(extractJdxrSessionId({ success: true }), null);

  const endpoints = buildJdxrEndpoints('https://api.example.com', 'sess/123');
  assert.equal(endpoints.jd, 'https://api.example.com/api/jdxr/session/sess%2F123/jd');
  assert.equal(endpoints.resume, 'https://api.example.com/api/jdxr/session/sess%2F123/resume');
  assert.equal(endpoints.analyze, 'https://api.example.com/api/jdxr/session/sess%2F123/analyze');
  assert.equal(endpoints.ai, 'https://api.example.com/api/jdxr/session/sess%2F123/ai');
  assert.equal(
    endpoints.aiImprovements,
    'https://api.example.com/api/jdxr/session/sess%2F123/ai/improvements'
  );
});

test('normalizeJdxrAnalyzeResponse maps backend { session, job, match } payload', () => {
  const normalized = normalizeJdxrAnalyzeResponse({
    success: true,
    session: { session_id: 'sess-1' },
    job: { job_title: 'Senior Backend Engineer' },
    match: {
      score: 84,
      readiness: 'Strong Match',
      required_skills: {
        score: 90,
        matched: [{ skill: 'Python' }, { skill: 'FastAPI' }],
        missing: [{ skill: 'Kubernetes' }],
        partial: [{ skill: 'PostgreSQL' }],
      },
      preferred_skills: {
        score: 75,
        matched: ['Docker'],
        missing: ['Terraform'],
      },
      experience_alignment: { score: 82 },
      project_alignment: { score: 80 },
      strengths: ['Strong Python microservices background'],
      critical_gaps: ['Add container orchestration depth'],
      recommendations: ['Highlight PostgreSQL query tuning'],
    },
  });

  assert.equal(normalized.overall_score, 84);
  assert.equal(normalized.job_title, 'Senior Backend Engineer');
  assert.deepEqual(normalized.matched_skills, ['Python', 'FastAPI', 'Docker']);
  assert.deepEqual(normalized.missing_skills, ['Kubernetes', 'PostgreSQL', 'Terraform']);
  assert.equal(normalized.score_breakdown?.required_skills, 90);
  assert.equal(normalized.score_breakdown?.preferred_skills, 75);
  assert.equal(normalized.score_breakdown?.experience, 82);
  assert.equal(normalized.score_breakdown?.semantic_similarity, 80);
});

test('authenticated & anonymous upload unwrapping and active resume selection preserve isolation', () => {
  const authResult = unwrapAuthenticatedUpload({
    success: true,
    file_id: 'res-abc',
    resume: { id: 'res-abc', filename: 'resume.pdf', is_active: true },
    analysis: {
      overall_insights: { fit_score: 88, highlights: ['Strong API design'] },
      raw_text: 'must be stripped before browser storage',
    },
  });
  assert.equal(authResult.resumeId, 'res-abc');
  assert.equal(authResult.filename, 'resume.pdf');
  assert.equal('raw_text' in authResult.analysis, false);

  const anonResult = unwrapAnonymousUpload({
    success: true,
    file_id: 'anon-999',
    analysis: {
      metadata: { file_id: 'anon-999', filename: 'guest.docx' },
      overall_insights: { fit_score: 79 },
      extracted_text: 'must be stripped',
    },
  });
  assert.equal(anonResult.fileId, 'anon-999');
  assert.equal(anonResult.filename, 'guest.docx');
  assert.equal('extracted_text' in anonResult.analysis, false);

  const selected = selectActiveResume([
    { id: 'r1', filename: 'old.pdf', is_active: false },
    { id: 'r2', filename: 'active.pdf', is_active: true },
  ]);
  assert.equal(selected?.id, 'r2');

  const fallbackLatest = selectActiveResume([
    { id: 'r3', filename: 'latest.pdf', is_active: false },
    { id: 'r4', filename: 'older.pdf', is_active: false },
  ]);
  assert.equal(fallbackLatest?.id, 'r3');
});

test('normalizeDeterministicAnalysis reads canonical backend AnalysisService fields', () => {
  const normalized = normalizeDeterministicAnalysis(
    {
      overall_insights: {
        fit_score: 86.4,
        highlights: ['Clear backend impact', 'Quantified delivery metrics'],
      },
      metrics: {
        role_alignment: 'Backend Engineer',
      },
      skill_strengths: [
        { name: 'Python', score: 92 },
        { name: 'FastAPI', score: 88 },
      ],
      role_matches: [
        { title: 'Backend Engineer', match: 91, summary: 'High overlap' },
      ],
      next_actions: ['Add system architecture metrics'],
      candidate_info: { skills_count: 14 },
      metadata: { file_id: 'res-1', filename: 'cv.pdf' },
    },
    { resumeId: 'res-1' }
  );

  assert.ok(normalized);
  assert.equal(normalized.score, 86);
  assert.equal(normalized.filename, 'cv.pdf');
  assert.equal(normalized.skillsCount, 14);
  assert.equal(normalized.roleAlignment, 'Backend Engineer');
  assert.deepEqual(normalized.highlights, ['Clear backend impact', 'Quantified delivery metrics']);
  assert.equal(normalized.skillProgress[0].name, 'Python');
  assert.equal(normalized.roleMatches[0].title, 'Backend Engineer');
  assert.deepEqual(normalized.nextActions, ['Add system architecture metrics']);
});

test('authenticated AI request builders emit only Pydantic-allowed fields (extra=forbid safe)', () => {
  const guidanceNoJd = buildAuthenticatedAiGuidancePayload();
  assert.deepEqual(Object.keys(guidanceNoJd), ['task']);
  assert.equal(guidanceNoJd.task, 'resume_career_guidance');
  assert.equal('analysis_data' in guidanceNoJd, false);
  assert.equal('job_description' in guidanceNoJd, false);

  const guidanceWithJd = buildAuthenticatedAiGuidancePayload('  Senior Python Role  ');
  assert.deepEqual(guidanceWithJd, {
    task: 'resume_career_guidance',
    target_job_description: 'Senior Python Role',
  });

  const improvementsEmpty = buildAuthenticatedAiImprovementsPayload('   ');
  assert.deepEqual(improvementsEmpty, {});

  const improvementsWithJd = buildAuthenticatedAiImprovementsPayload('Staff Engineer');
  assert.deepEqual(improvementsWithJd, {
    target_job_description: 'Staff Engineer',
  });
});

test('anonymous AI endpoints target backend/routes/analysis.py with file_id query param', () => {
  const guidanceReq = buildAnonymousAiGuidanceRequest('https://api.example.com', 'file-42');
  assert.equal(guidanceReq.url, 'https://api.example.com/api/analysis/ai?file_id=file-42');
  assert.deepEqual(guidanceReq.body, { task: 'resume_career_guidance' });

  const improvementsUrl = buildAnonymousAiImprovementsUrl('https://api.example.com', 'file-42');
  assert.equal(
    improvementsUrl,
    'https://api.example.com/api/analysis/ai/improvements?file_id=file-42'
  );
});

test('AI response normalizers handle complete responses and disabled/grounding_failed notices', () => {
  const guidanceComplete = normalizeAiGuidanceResponse({
    success: true,
    ai_status: 'complete',
    ai: {
      status: 'complete',
      summary: 'Strong backend trajectory.',
      strengths: [{ text: 'Solid FastAPI API design' }],
      priority_gaps: [{ text: 'Add cloud deployment evidence' }],
      learning_actions: [{ text: 'Practice distributed tracing' }],
      resume_actions: [{ text: 'Quantify API latency improvements' }],
      interview_actions: [{ text: 'Prepare SQL indexing walkthroughs' }],
      confidence_notes: ['Grounded in deterministic analysis'],
    },
  });
  assert.equal(guidanceComplete.status, 'complete');
  assert.equal(guidanceComplete.notice, undefined);
  assert.equal(guidanceComplete.summary, 'Strong backend trajectory.');
  assert.deepEqual(guidanceComplete.strengths, ['Solid FastAPI API design']);
  assert.deepEqual(guidanceComplete.gaps, ['Add cloud deployment evidence']);
  assert.equal(guidanceComplete.actionPlan.length, 3);

  const guidanceDisabled = normalizeAiGuidanceResponse({
    success: true,
    ai_status: 'disabled',
    ai: { status: 'disabled', summary: '' },
  });
  assert.equal(guidanceDisabled.status, 'disabled');
  assert.ok(guidanceDisabled.notice?.includes('disabled'));

  const improvementsComplete = normalizeAiImprovementsResponse({
    success: true,
    ai_status: 'complete',
    ai: {
      status: 'complete',
      summary: 'Focused bullet revisions.',
      improvements: [
        {
          title: 'Quantify scale',
          problem: 'Built backend APIs',
          recommendation: 'Built FastAPI endpoints serving 10k requests/day',
          category: 'impact',
          priority: 'high',
          action_type: 'rewrite_suggestion',
          fact_status: 'verified_evidence',
        },
      ],
    },
  });
  assert.equal(improvementsComplete.suggestions.length, 1);
  assert.equal(improvementsComplete.suggestions[0].original, 'Built backend APIs');
  assert.equal(
    improvementsComplete.suggestions[0].improved,
    'Built FastAPI endpoints serving 10k requests/day'
  );
});

test('buildApplicationsQueryString encodes filters, clamps limit/offset, and omits all status', () => {
  assert.equal(buildApplicationsQueryString(), '');
  assert.equal(
    buildApplicationsQueryString({
      status: 'all',
      search: '   ',
      sort: 'updated_desc',
      limit: 20,
      offset: 0,
    }),
    '?sort=updated_desc&limit=20&offset=0'
  );
  assert.equal(
    buildApplicationsQueryString({
      status: 'interview',
      search: '  Acme Corp  ',
      sort: 'match_desc',
      limit: 250,
      offset: -5,
    }),
    '?status=interview&search=Acme+Corp&sort=match_desc&limit=100&offset=0'
  );
});

test('getAllowedNextStatuses mirrors backend Phase 4D transition rules', () => {
  for (const status of APPLICATION_STATUS_ORDER) {
    assert.ok(APPLICATION_STATUS_META[status].label.length > 0);
    assert.deepEqual(getAllowedNextStatuses(status), ALLOWED_APPLICATION_TRANSITIONS[status]);
  }
  assert.deepEqual(getAllowedNextStatuses('saved'), ['saved', 'applied', 'withdrawn']);
  assert.equal(getAllowedNextStatuses('saved').includes('offer'), false);
  assert.equal(getAllowedNextStatuses('accepted').includes('rejected'), false);
  assert.equal(getAllowedNextStatuses('rejected').includes('applied'), true);
  assert.equal(getAllowedNextStatuses('offer').includes('accepted'), true);
});

test('duplicate detection matches company and title case-insensitively with trimming', () => {
  const existing = [
    { id: 'app-1', company: 'Acme Systems', job_title: 'Senior Backend Engineer' },
    { id: 'app-2', company: 'Globex', job_title: 'Data Engineer' },
  ];
  assert.equal(isDuplicateApplication(existing, ' acme systems ', 'senior backend engineer'), true);
  assert.equal(
    findDuplicateApplication(existing, 'ACME SYSTEMS', 'Senior Backend Engineer')?.id,
    'app-1'
  );
  assert.equal(isDuplicateApplication(existing, 'Acme Systems', 'Frontend Engineer'), false);
  assert.equal(findDuplicateApplication(existing, '   ', '   '), null);
});

test('normalizeApplicationMatchData reuses JDxR normalizer and payload builders respect extra=forbid', () => {
  const normalized = normalizeApplicationMatchData(
    {
      score: 78,
      readiness: 'Good Match',
      required_skills: {
        score: 80,
        matched: [{ skill: 'TypeScript' }],
        missing: [{ skill: 'GraphQL' }],
      },
    },
    'Full Stack Engineer'
  );
  assert.ok(normalized);
  assert.equal(normalized.overall_score, 78);
  assert.equal(normalized.job_title, 'Full Stack Engineer');
  assert.deepEqual(normalized.matched_skills, ['TypeScript']);
  assert.deepEqual(normalized.missing_skills, ['GraphQL']);
  assert.equal(normalizeApplicationMatchData(null), null);

  assert.deepEqual(buildApplicationAiPayload('jdxr_gap_explanation'), {
    task: 'jdxr_gap_explanation',
  });
  assert.deepEqual(buildApplicationAiPayload('jdxr_interview_guidance', '  res-123  '), {
    task: 'jdxr_interview_guidance',
    resume_id: 'res-123',
  });
  assert.deepEqual(buildApplicationMatchPayload('  '), {});
  assert.deepEqual(buildApplicationMatchPayload('res-456'), { resume_id: 'res-456' });
});

test('resolveResumeLabel displays filename when available and falls back safely', () => {
  const resumes = [{ id: '12345678-1234-1234-1234-123456789abc', filename: 'backend-cv.pdf' }];
  assert.equal(
    resolveResumeLabel('12345678-1234-1234-1234-123456789abc', resumes),
    'backend-cv.pdf'
  );
  assert.equal(
    resolveResumeLabel('abcdef12-0000-0000-0000-000000000000', resumes),
    'Resume abcdef12…'
  );
  assert.equal(resolveResumeLabel(null, resumes), 'No resume linked');
});

test('timeout presets align with Render cold start and backend AI retry budget', () => {
  assert.ok(STANDARD_API_TIMEOUT_MS >= 60_000);
  // Backend total_timeout_seconds ceiling = 50s across retries;
  // 90s covers either 35-40s cold start + 50s bounded backend retry,
  // or 60s cold start + 25s single Gemini attempt.
  assert.ok(AI_API_TIMEOUT_MS >= 50_000 + 35_000);
  assert.ok(AI_API_TIMEOUT_MS >= 60_000 + 25_000);
  assert.ok(AI_API_TIMEOUT_MS >= STANDARD_API_TIMEOUT_MS);
});

test('fetchWithTimeout resolves, times out, and respects external cancellation', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response('ok', { status: 200 })) as typeof fetch;
    const okRes = await fetchWithTimeout('https://example.invalid/ping', { timeoutMs: 200 });
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), 'ok');

    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      })) as typeof fetch;

    await assert.rejects(
      () => fetchWithTimeout('https://example.invalid/slow', { timeoutMs: 25 }),
      (err: unknown) =>
        err instanceof RequestTimeoutError &&
        err.status === 504 &&
        err.message.includes('preserved')
    );

    const external = new AbortController();
    const pending = fetchWithTimeout('https://example.invalid/cancel', {
      timeoutMs: 5_000,
      signal: external.signal,
    });
    external.abort();
    await assert.rejects(() => pending, RequestCancelledError);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchWithTimeout and fetchJsonWithTimeout guard stalled and cancelled response bodies', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Headers resolve immediately, body stalls past timeout -> must throw RequestTimeoutError & cancel stream
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start() {
            // Never enqueues or closes within test deadline
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const stalledRes = await fetchWithTimeout('https://example.invalid/stalled-body', {
      timeoutMs: 30,
    });
    await assert.rejects(() => stalledRes.json(), RequestTimeoutError);
    assert.equal(cancelled, true);

    // 2. fetchJsonWithTimeout must NOT swallow timeout on stalled body
    cancelled = false;
    await assert.rejects(
      () => fetchJsonWithTimeout('https://example.invalid/stalled-json', { timeoutMs: 30 }),
      RequestTimeoutError
    );
    assert.equal(cancelled, true);

    // 3. External cancellation while body is stalled must throw RequestCancelledError
    cancelled = false;
    const controller = new AbortController();
    const bodyPromise = fetchJsonWithTimeout('https://example.invalid/cancel-body', {
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(() => bodyPromise, RequestCancelledError);
    assert.equal(cancelled, true);

    // 4. Valid JSON parses and malformed/empty bodies return null
    globalThis.fetch = (async () =>
      new Response('{"ok":true}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const okJson = await fetchJsonWithTimeout<{ ok: boolean }>('https://example.invalid/ok', {
      timeoutMs: 200,
    });
    assert.deepEqual(okJson.data, { ok: true });

    globalThis.fetch = (async () =>
      new Response('{not-json', { status: 200 })) as typeof fetch;
    const badJson = await fetchJsonWithTimeout('https://example.invalid/bad', { timeoutMs: 200 });
    assert.equal(badJson.data, null);

    globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
    const emptyRes = await fetchJsonWithTimeout('https://example.invalid/empty', {
      timeoutMs: 200,
    });
    assert.equal(emptyRes.data, null);
    assert.equal(emptyRes.response.status, 204);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


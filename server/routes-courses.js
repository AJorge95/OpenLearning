import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import { config } from './config.js';
import { createCourseAccessChecker, enumQuery, fail, pageQuery, requireAuth, requireObjectBody, requireStaff, requireCourseManager, requireEditableCourseManager, requireCourseViewer } from './http.js';
import { assertPublishable, canLearnerAccess, courseFromLesson, courseSummaries, courseSummary, enrollLearner, getCoursePayload, isLessonUnlocked, moduleCourse, quizCourse } from './course-service.js';
import { likeContains, textSearchPredicate } from './sql.js';
import { writeAuditLog, writeSystemLog } from './log-store.js';
import { validateLessonResourceUrl } from '../shared/resource-url-validation.js';
import { learnerCommentLimiter, learnerReactionLimiter, learnerPlaybackDiagnosticLimiter, quizAttemptLimiter } from './rate-limits.js';
import { canonicalCourse, logicalCourseId, publishRevision, publishedVersion } from './course-versioning.js';
import { certificatePayload, findCourseCertificate, issueCertificateIfComplete } from './certificate-service.js';
import { syncUnlockedPathStates } from './routes-programs.js';
import { beginLessonWatch, getLessonWatchProgress, lessonVideoWasWatched, recordLessonWatchProgress, rewindLessonWatch, seekLessonWatch } from './lesson-watch.js';
import { readMp4Duration } from './mp4-duration.js';
import { createVideoDurationReader } from './video-duration-reader.js';
import { selectRandomQuizQuestions } from './quiz-question-selection.js';
import { appVersion } from './app-version.js';
import { normalizeVideoPlaybackDiagnostics, playbackDiagnosticMessages, rejectedVideoProgressLog } from './lesson-watch-diagnostics.js';

export const courseRouter = Router();
courseRouter.use(requireAuth);
const COURSE_PAGE_SIZE = 24;
const MAX_COURSE_PAGE = 100_000;
const readCachedVideoDuration = createVideoDurationReader(readMp4Duration);

function paginationWindow(total, value, requestedPageSize = COURSE_PAGE_SIZE) {
  const requestedPage = pageQuery(value, MAX_COURSE_PAGE);
  const pageSize = requestedPageSize;
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / pageSize)));
  return { page, pageSize, offset: (page - 1) * pageSize, hasMore: page * pageSize < total };
}

function textField(value, label, max, { required = false } = {}) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    fail(400, `${label} must be text.`, 'validation_error');
  }
  const result = typeof value === 'string' ? value.trim() : '';
  if (required && !result) fail(400, `${label} is required.`, 'validation_error');
  if (result.length > max) fail(400, `${label} must be ${max} characters or fewer.`, 'validation_error');
  return result;
}

function intField(value, label, min, max) {
  const number = value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) {
    fail(400, `${label} must be between ${min} and ${max}.`, 'validation_error');
  }
  return number;
}

function booleanField(value, label) {
  if (typeof value !== 'boolean') fail(400, `${label} must be true or false.`, 'validation_error');
  return value;
}

function normalizedQuizQuestion(question, label = 'Final exam question') {
  if (!question || typeof question !== 'object' || Array.isArray(question)) fail(400, 'Each final exam question must be an object.', 'validation_error');
  if (!Array.isArray(question.choices) || question.choices.length < 2 || question.choices.length > 6) {
    fail(400, 'Each final exam question must have between two and six answer choices.', 'validation_error');
  }
  let correctChoiceCount = 0;
  for (const choice of question.choices) {
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) fail(400, 'Each answer choice must be an object.', 'validation_error');
    if (choice.isCorrect !== undefined && typeof choice.isCorrect !== 'boolean') fail(400, 'Correct-answer flags must be true or false.', 'validation_error');
    if (choice.isCorrect === true) correctChoiceCount += 1;
  }
  if (correctChoiceCount !== 1) fail(400, 'Each final exam question must have exactly one correct answer.', 'validation_error');
  return {
    prompt: textField(question.prompt, label, 1000, { required: true }),
    explanation: textField(question.explanation, 'Explanation', 1000),
    choices: question.choices.map((choice) => ({
      text: textField(choice.text, 'Answer choice', 500, { required: true }),
      isCorrect: choice.isCorrect === true,
    })),
  };
}

function finalExamForManager(courseId, user) {
  const course = requireCourseManager(courseId, user);
  const exam = db.prepare('SELECT * FROM quizzes WHERE course_id = ?').get(course.id);
  return { course, exam };
}

function finalExamForEditor(courseId, user) {
  const course = requireEditableCourseManager(courseId, user);
  const exam = db.prepare('SELECT * FROM quizzes WHERE course_id = ?').get(course.id);
  return { course, exam };
}

function courseFileDirectory(courseId) {
  const root = path.resolve(config.mediaRoot);
  const candidate = path.resolve(root, logicalCourseId(courseId) || courseId);
  if (!candidate.startsWith(`${root}${path.sep}`)) fail(400, 'Invalid course identifier.', 'invalid_path');
  return candidate;
}

function syncLearnerPathsForCourse(courseId, userId) {
  const logicalId = logicalCourseId(courseId) || courseId;
  const paths = db.prepare(`SELECT DISTINCT e.path_id FROM learning_path_enrollments e
    JOIN learning_path_courses pc ON pc.path_id = e.path_id
    WHERE e.user_id = ? AND pc.course_id = ?`).all(userId, logicalId);
  syncUnlockedPathStates(paths.map((path) => path.path_id), userId);
}

async function removeCourseMediaFile(courseId, fileName, message, details = {}) {
  const logicalId = logicalCourseId(courseId) || courseId;
  if (db.prepare('SELECT 1 FROM course_versions WHERE course_id = ? LIMIT 1').get(logicalId)) return;
  try {
    await fs.promises.rm(path.join(courseFileDirectory(logicalId), fileName), { force: true });
  } catch (error) {
    writeSystemLog('error', 'media', message, {
      courseId,
      ...details,
      errorName: String(error?.name || 'Error').slice(0, 100),
      errorCode: typeof error?.code === 'string' ? error.code.slice(0, 100) : undefined,
    });
  }
}

function accessiblePublishedCourses(user, filters = {}) {
  const clauses = ["c.status = 'published'", 'c.logical_course_id IS NULL'];
  const params = [];
  if (filters.query) {
    const search = textSearchPredicate(['c.title', 'c.description', 'c.category'], filters.query);
    clauses.push(`(${search.sql})`);
    params.push(...search.params);
  }
  if (filters.category) {
    clauses.push('c.category = ?');
    params.push(filters.category);
  }
  if (user.role === 'admin' || user.role === 'moderator') {
    clauses.push("(c.visibility = 'public' OR c.visibility = 'private')");
  } else {
    clauses.push("(c.visibility = 'public' OR EXISTS (SELECT 1 FROM course_grants g WHERE g.course_id = c.id AND g.user_id = ?))");
    params.push(user.id);
  }
  const orderBy = filters.sort === 'title' ? 'c.title COLLATE NOCASE ASC' : 'c.updated_at DESC';
  const where = clauses.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS count FROM courses c WHERE ${where}`).get(...params).count;
  const { page, pageSize, offset, hasMore } = paginationWindow(total, filters.page);
  const courses = db.prepare(`SELECT c.* FROM courses c WHERE ${where} ORDER BY ${orderBy}, c.id ASC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset);
  return { courses, total, page, pageSize, hasMore };
}

function accessibleLearningCoursePage(user, requestedPageValue) {
  const requestedPage = pageQuery(requestedPageValue, MAX_COURSE_PAGE);
  const requestedOffset = (requestedPage - 1) * COURSE_PAGE_SIZE;
  const requestedEnd = requestedOffset + COURSE_PAGE_SIZE;
  const pageCandidateIds = [];
  const trailingCandidateIds = [];
  let total = 0;
  const canViewCourse = createCourseAccessChecker(user);
  const candidates = db.prepare(`WITH course_activity(course_id, activity_at, precedence) AS (
      SELECT e.course_id, e.enrolled_at, 0 FROM enrollments e WHERE e.user_id = ?
      UNION ALL
      SELECT g.course_id, g.granted_at, 1 FROM course_grants g WHERE g.user_id = ?
      UNION ALL
      SELECT pc.course_id, e.enrolled_at, 2 FROM learning_path_enrollments e
        JOIN learning_paths lp ON lp.id = e.path_id AND lp.status = 'published'
        JOIN learning_path_courses pc ON pc.path_id = e.path_id
        WHERE e.user_id = ?
    ), activity_by_course AS (
      SELECT course_id, COALESCE(
        MAX(CASE precedence WHEN 0 THEN activity_at END),
        MAX(CASE precedence WHEN 1 THEN activity_at END),
        MAX(CASE precedence WHEN 2 THEN activity_at END)
      ) AS activity_at
      FROM course_activity GROUP BY course_id
    )
    SELECT c.id, c.logical_course_id, c.status, c.visibility FROM activity_by_course a JOIN courses c ON c.id = a.course_id
    WHERE c.status = 'published'
    ORDER BY a.activity_at DESC, c.id ASC`).iterate(user.id, user.id, user.id);

  for (const course of candidates) {
    if (!canViewCourse(course)) continue;
    if (total >= requestedOffset && total < requestedEnd) pageCandidateIds.push(course.id);
    if (trailingCandidateIds.length === COURSE_PAGE_SIZE) trailingCandidateIds.shift();
    trailingCandidateIds.push(course.id);
    total += 1;
  }

  const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / COURSE_PAGE_SIZE)));
  const lastPageSize = total === 0 ? 0 : (total - 1) % COURSE_PAGE_SIZE + 1;
  const selectedCourseIds = page === requestedPage
    ? pageCandidateIds
    : trailingCandidateIds.slice(-lastPageSize);
  // Access checks need only the narrow candidate rows; fetch display fields for this page afterward.
  const coursesById = selectedCourseIds.length
    ? new Map(db.prepare(`SELECT * FROM courses WHERE id IN (${selectedCourseIds.map(() => '?').join(', ')})`)
      .all(...selectedCourseIds).map((course) => [course.id, course]))
    : new Map();
  return {
    courses: selectedCourseIds.map((courseId) => coursesById.get(courseId)).filter(Boolean),
    total,
    page,
    pageSize: COURSE_PAGE_SIZE,
    hasMore: page * COURSE_PAGE_SIZE < total,
  };
}

function requireLearnerLesson(lessonId, user) {
  const lesson = courseFromLesson(lessonId);
  if (!lesson) fail(404, 'Lesson not found.', 'not_found');
  if (user.role !== 'learner') fail(403, 'Only learners can react to or comment on lessons.', 'forbidden');
  requireCourseViewer(lesson.id, user);
  if (lesson.status !== 'published') fail(404, 'Lesson not found.', 'not_found');
  if (!isLessonUnlocked(lessonId, user)) fail(423, 'Complete the previous lesson before opening this one.', 'lesson_locked');
  return lesson;
}

function requireWatchableLesson(lessonId, user) {
  const lesson = courseFromLesson(lessonId);
  if (!lesson) fail(404, 'Lesson not found.', 'not_found');
  requireCourseViewer(lesson.id, user);
  if (lesson.status !== 'published' || !lesson.media_id) fail(404, 'Lesson video is not available.', 'not_found');
  if (!isLessonUnlocked(lessonId, user)) fail(423, 'Complete the previous lesson before opening this one.', 'lesson_locked');
  return lesson;
}

async function verifiedVideoDuration(lesson) {
  const media = db.prepare('SELECT id, file_name, duration_seconds FROM media_files WHERE id = ? AND media_kind = \'video\'')
    .get(lesson.media_id);
  if (!media) fail(404, 'Lesson video is not available.', 'not_found');
  if (Number.isFinite(media.duration_seconds) && media.duration_seconds > 0) return media.duration_seconds;
  const base = courseFileDirectory(lesson.id);
  const filePath = path.resolve(base, media.file_name);
  if (!filePath.startsWith(`${base}${path.sep}`)) fail(404, 'Lesson video is not available.', 'not_found');
  let duration;
  try {
    duration = await readCachedVideoDuration(media.id, filePath);
  } catch (error) {
    // The MP4 reader returns null for invalid metadata; a thrown error means the file could not be read.
    writeSystemLog('warn', 'video-duration', 'Video duration could not be read', {
      mediaId: media.id,
      errorName: String(error?.name || 'Error').slice(0, 100),
      ...(typeof error?.code === 'string' ? { errorCode: error.code.slice(0, 100) } : {}),
    });
    fail(503, 'The video file could not be read. Retry, or contact your course administrator if the problem continues.',
      'video_duration_read_unavailable');
  }
  if (!Number.isFinite(duration) || duration <= 0) {
    fail(422, 'This video duration could not be verified. Contact your course administrator.', 'video_duration_unavailable');
  }
  try {
    db.prepare('UPDATE media_files SET duration_seconds = ? WHERE id = ? AND duration_seconds IS NULL').run(duration, media.id);
    const cachedDuration = db.prepare('SELECT duration_seconds FROM media_files WHERE id = ?').get(media.id)?.duration_seconds;
    return Number.isFinite(cachedDuration) && cachedDuration > 0 ? cachedDuration : duration;
  } catch (error) {
    // Persisting the verified duration is only a cache; learners can still load playback progress without it.
    writeSystemLog('warn', 'video-duration', 'Verified video duration could not be cached', {
      mediaId: media.id,
      errorName: String(error?.name || 'Error').slice(0, 100),
      ...(typeof error?.code === 'string' ? { errorCode: error.code.slice(0, 100) } : {}),
    });
    return duration;
  }
}

function requireFeedbackLesson(lessonId, user) {
  const lesson = courseFromLesson(lessonId);
  if (!lesson) fail(404, 'Lesson not found.', 'not_found');
  if (user.role === 'learner') requireCourseViewer(lesson.id, user);
  else if (!['admin', 'moderator'].includes(user.role)) fail(403, 'You do not have permission to view lesson feedback.', 'forbidden');
  if (lesson.status !== 'published') fail(404, 'Lesson not found.', 'not_found');
  return lesson;
}

function lessonReactionSummary(lessonId, userId) {
  const summary = db.prepare(`SELECT
    COUNT(CASE WHEN reaction = 'like' THEN 1 END) AS likes,
    COUNT(CASE WHEN reaction = 'dislike' THEN 1 END) AS dislikes,
    MAX(CASE WHEN user_id = ? THEN reaction END) AS user_reaction
    FROM lesson_reactions WHERE lesson_id = ?`).get(userId, lessonId);
  return {
    reaction: summary.user_reaction || null,
    counts: { like: summary.likes, dislike: summary.dislikes },
  };
}

courseRouter.get('/courses', (req, res) => {
  const query = textField(req.query.q, 'Search', 120);
  const category = textField(req.query.category, 'Category', 100);
  const sort = enumQuery(req.query.sort, 'sort order', ['recent', 'title'], 'recent');
  const includeCategories = enumQuery(req.query.includeCategories, 'category option', ['0', '1'], '1') === '1';
  const { courses, total, page, pageSize } = accessiblePublishedCourses(req.currentUser, { query, category, sort, page: req.query.page });
  const response = { courses: courseSummaries(courses, req.currentUser), total, page, pageSize, hasMore: page * pageSize < total };
  if (includeCategories) {
    response.categories = db.prepare(`
      SELECT DISTINCT c.category FROM courses c WHERE c.status = 'published' AND c.logical_course_id IS NULL AND (
        c.visibility = 'public' OR ? IN ('admin', 'moderator') OR
        EXISTS (SELECT 1 FROM course_grants g WHERE g.course_id = c.id AND g.user_id = ?)
      ) ORDER BY c.category COLLATE NOCASE
    `).all(req.currentUser.role, req.currentUser.id).map((row) => row.category);
  }
  res.json(response);
});

courseRouter.get('/my-learning', (req, res) => {
  const { courses, total, page, pageSize, hasMore } = accessibleLearningCoursePage(req.currentUser, req.query.page);
  const includeCertificates = enumQuery(req.query.includeCertificates, 'certificate option', ['0', '1'], '1');
  const certificateData = includeCertificates === '0' ? {} : learnerCertificatePage(req.currentUser.id, req.query.certificatesPage);
  res.json({ courses: courseSummaries(courses, req.currentUser), total, page, pageSize, hasMore, ...certificateData });
});

function learnerCertificatePage(userId, requestedPage) {
  const total = db.prepare('SELECT COUNT(*) AS count FROM course_certificates WHERE user_id = ?').get(userId).count;
  const { page, pageSize, offset, hasMore } = paginationWindow(total, requestedPage, 20);
  const certificates = db.prepare(`SELECT * FROM course_certificates WHERE user_id = ?
    ORDER BY issued_at DESC, id DESC LIMIT ? OFFSET ?`).all(userId, pageSize, offset).map(certificatePayload);
  return { certificates, certificatesTotal: total, certificatesPage: page, certificatesPageSize: pageSize, certificatesHasMore: hasMore };
}

courseRouter.get('/my-learning/certificates', (req, res) => {
  const { certificates, certificatesTotal, certificatesPage, certificatesPageSize, certificatesHasMore } = learnerCertificatePage(req.currentUser.id, req.query.page);
  res.json({ certificates, total: certificatesTotal, page: certificatesPage, pageSize: certificatesPageSize, hasMore: certificatesHasMore });
});

courseRouter.get('/manage/courses', requireStaff, (req, res) => {
  const query = textField(req.query.q, 'Search', 120);
  const status = enumQuery(req.query.status, 'course status', ['all', 'draft', 'published', 'archived'], 'all');
  const clauses = ['c.logical_course_id IS NULL'];
  const params = [];
  if (status === 'draft') {
    clauses.push(`(c.status = 'draft' OR (c.status = 'published' AND revision.revision_course_id IS NOT NULL))`);
  } else if (status !== 'all') {
    clauses.push('c.status = ?');
    params.push(status);
  }
  if (query) {
    const search = textSearchPredicate([
      'c.title', 'c.description', 'c.category',
      'draft.title', 'draft.description', 'draft.category',
    ], query);
    clauses.push(`(${search.sql})`);
    params.push(...search.params);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const from = `FROM courses c JOIN users u ON u.id = c.created_by
    LEFT JOIN course_revisions revision ON revision.course_id = c.id
    LEFT JOIN courses draft ON draft.id = revision.revision_course_id`;
  const total = db.prepare(`SELECT COUNT(*) AS count ${from} ${where}`).get(...params).count;
  const { page, pageSize, offset } = paginationWindow(total, req.query.page, 50);
  const rows = db.prepare(`
    SELECT c.*, u.username AS owner,
      revision.revision_course_id, revision.review_status,
      draft.title AS draft_title, draft.description AS draft_description, draft.category AS draft_category,
      draft.visibility AS draft_visibility, draft.cover_media_id AS draft_cover_media_id,
      draft.updated_at AS draft_updated_at
    ${from} ${where} ORDER BY COALESCE(draft.updated_at, c.updated_at) DESC, c.id ASC LIMIT ? OFFSET ?
  `).all(...params, pageSize, offset);
  const courses = courseSummaries(rows, req.currentUser).map((course, index) => {
    const row = rows[index];
    const hasUnpublishedChanges = Boolean(row.revision_course_id);
    if (!hasUnpublishedChanges) return { ...course, hasUnpublishedChanges: false };
    return {
      ...course,
      title: row.draft_title,
      description: row.draft_description,
      category: row.draft_category,
      visibility: row.draft_visibility,
      coverMediaId: row.draft_cover_media_id,
      coverUrl: row.draft_cover_media_id ? `/media/${row.draft_cover_media_id}` : null,
      updatedAt: row.draft_updated_at,
      hasUnpublishedChanges: true,
      reviewStatus: row.review_status || 'draft',
    };
  });
  res.json({ courses, total, page, pageSize });
});

courseRouter.get('/courses/:courseId', (req, res) => {
  const course = requireCourseViewer(req.params.courseId, req.currentUser);
  const includeQuizQuestions = enumQuery(req.query.includeQuizQuestions, 'quiz question option', ['0', '1'], '1') === '1';
  const includeLatestAttempts = enumQuery(req.query.includeLatestAttempts, 'quiz attempt option', ['0', '1'], '1') === '1';
  const includeLessonDetails = enumQuery(req.query.includeLessonDetails, 'lesson detail option', ['0', '1'], '1') === '1';
  const quizId = req.query.quizId;
  if (quizId !== undefined && (typeof quizId !== 'string' || !quizId || quizId.length > 120 || quizId.trim() !== quizId)) {
    fail(400, 'Choose a valid quiz.', 'validation_error');
  }
  if (quizId !== undefined && !includeQuizQuestions) {
    fail(400, 'Quiz question selection requires quiz questions.', 'validation_error');
  }
  res.json({ course: getCoursePayload(course, req.currentUser, {
    includeQuizQuestions,
    includeLatestAttempts,
    includeLessonDetails,
    ...(quizId ? { quizId } : {}),
  }) });
});

function requireCertificateIssuanceEligibility(courseRef, user) {
  if (user.role !== 'learner') fail(403, 'Only learners can earn course certificates.', 'forbidden');
  const course = requireCourseViewer(courseRef, user);
  if (course.status !== 'published') fail(404, 'Course not found.', 'not_found');
  if (!courseSummary(course, user).completed) {
    fail(409, 'Complete all lessons and pass the required quizzes to earn this certificate.', 'course_incomplete');
  }
  const account = db.prepare('SELECT first_name, last_name FROM users WHERE id = ?').get(user.id);
  if (!account?.first_name?.trim() || !account.last_name?.trim()) {
    fail(409, 'Add your first and last name in Account settings to receive your certificate.', 'certificate_name_required');
  }
  return course;
}

courseRouter.get('/certificates/:certificateRef', (req, res) => {
  const saved = db.prepare('SELECT * FROM course_certificates WHERE id = ? AND user_id = ?')
    .get(req.params.certificateRef, req.currentUser.id);
  if (saved) return res.json({ certificate: certificatePayload(saved) });
  const existing = findCourseCertificate(req.params.certificateRef, req.currentUser.id);
  if (existing) return res.json({ certificate: certificatePayload(existing) });
  requireCertificateIssuanceEligibility(req.params.certificateRef, req.currentUser);
  fail(409, 'Your certificate is ready to be issued.', 'certificate_not_issued');
});

courseRouter.post('/certificates/:certificateRef/issue', (req, res) => {
  const issueCertificate = db.transaction(() => {
    const saved = db.prepare('SELECT * FROM course_certificates WHERE id = ? AND user_id = ?')
      .get(req.params.certificateRef, req.currentUser.id);
    if (saved) return { certificate: certificatePayload(saved), created: false };
    const existing = findCourseCertificate(req.params.certificateRef, req.currentUser.id);
    if (existing) return { certificate: certificatePayload(existing), created: false };
    const course = requireCertificateIssuanceEligibility(req.params.certificateRef, req.currentUser);
    const certificate = issueCertificateIfComplete(course.id, req.currentUser);
    if (!certificate) fail(409, 'Complete all lessons and pass the required quizzes to earn this certificate.', 'course_incomplete');
    return { certificate, created: true };
  });
  const result = issueCertificate.immediate();
  res.status(result.created ? 201 : 200).json({ certificate: result.certificate });
});

courseRouter.get('/lessons/:lessonId/watch-progress', async (req, res) => {
  const lesson = courseFromLesson(req.params.lessonId);
  if (!lesson) fail(404, 'Lesson not found.', 'not_found');
  requireCourseViewer(lesson.id, req.currentUser);
  if (lesson.status !== 'published' || !lesson.media_id) fail(404, 'Lesson video is not available.', 'not_found');
  if (req.currentUser.role === 'learner' && !isLessonUnlocked(lesson.lesson_id, req.currentUser)) {
    fail(423, 'Complete the previous lesson before opening this one.', 'lesson_locked');
  }
  const duration = await verifiedVideoDuration(lesson);
  res.json(getLessonWatchProgress(req.currentUser, lesson.lesson_id, duration));
});

courseRouter.post('/lessons/:lessonId/watch-progress/start', async (req, res) => {
  const lesson = requireWatchableLesson(req.params.lessonId, req.currentUser);
  const duration = await verifiedVideoDuration(lesson);
  res.json(beginLessonWatch(req.currentUser, lesson.lesson_id, duration));
});

courseRouter.post('/lessons/:lessonId/watch-progress/rewind', (req, res) => {
  const lesson = requireWatchableLesson(req.params.lessonId, req.currentUser);
  res.json(rewindLessonWatch(req.currentUser, lesson.lesson_id, req.body?.positionSeconds));
});

courseRouter.post('/lessons/:lessonId/watch-progress/seek', (req, res) => {
  const lesson = requireWatchableLesson(req.params.lessonId, req.currentUser);
  res.json(seekLessonWatch(req.currentUser, lesson.lesson_id, req.body?.positionSeconds));
});

courseRouter.post('/lessons/:lessonId/playback-diagnostics', learnerPlaybackDiagnosticLimiter, (req, res) => {
  const lesson = requireWatchableLesson(req.params.lessonId, req.currentUser);
  const playback = normalizeVideoPlaybackDiagnostics(req.body?.playback);
  if (!playbackDiagnosticMessages.has(playback?.event)) fail(400, 'Playback event is invalid.', 'invalid_playback_event');
  const progress = getLessonWatchProgress(req.currentUser, lesson.lesson_id);
  writeSystemLog(playback.event === 'recovery-attempt' ? 'info' : 'warn', 'lesson-watch', playbackDiagnosticMessages.get(playback.event), {
    userId: req.currentUser.id,
    courseId: lesson.id,
    lessonId: lesson.lesson_id,
    mediaId: lesson.media_id,
    appVersion,
    lastAcceptedPositionSeconds: progress.lastPositionSeconds,
    watchedUntilSeconds: progress.watchedUntilSeconds,
    verifiedDurationSeconds: progress.durationSeconds,
    clientPlayback: playback,
  });
  res.status(204).end();
});

courseRouter.put('/lessons/:lessonId/watch-progress', (req, res) => {
  const lesson = requireWatchableLesson(req.params.lessonId, req.currentUser);
  const progress = recordLessonWatchProgress(req.currentUser, lesson.lesson_id, req.body?.positionSeconds);
  if (progress.shouldLogAnomaly) {
    const diagnostic = rejectedVideoProgressLog(progress, req.body?.playback);
    writeSystemLog('warn', 'lesson-watch', diagnostic.message, {
      userId: req.currentUser.id,
      username: req.currentUser.username,
      role: req.currentUser.role,
      courseId: lesson.id,
      lessonId: lesson.lesson_id,
      mediaId: lesson.media_id,
      appVersion,
      ...diagnostic.details,
    });
  }
  const response = { ...progress };
  delete response.shouldLogAnomaly;
  delete response.anomaly;
  delete response.reportedPositionSeconds;
  delete response.lastAcceptedPositionSeconds;
  delete response.maximumCrediblePositionSeconds;
  delete response.availableCreditSeconds;
  delete response.rejectedAttemptCount;
  delete response.watchedSeconds;
  delete response.heartbeatAgeSeconds;
  delete response.creditedElapsedSeconds;
  res.json(response);
});

courseRouter.get('/manage/courses/:courseId', requireStaff, (req, res) => {
  const course = requireCourseManager(req.params.courseId, req.currentUser);
  res.json({ course: getCoursePayload(course, req.currentUser, { includeAnswers: true }) });
});

// Match learner summaries: carry history across versions by stable identity,
// scoped to this logical course. Only an explicit target for the current version
// requires fresh completion; group lessons so repeats never inflate percentages.
function courseAnalyticsHistory(context, eligibleSql, eligibleParameters) {
  return {
    parameters: [...eligibleParameters, context.course.id, context.courseId, context.version?.id ?? null],
    sql: `WITH eligible AS (${eligibleSql}),
      analytics_scope AS (SELECT ? AS content_id, ? AS logical_id, ? AS version_id),
      active_lessons AS (
        SELECT l.id, COALESCE(l.stable_id, l.id) AS stable_id
        FROM lessons l JOIN course_modules m ON m.id = l.module_id
        WHERE m.course_id = (SELECT content_id FROM analytics_scope)
      ),
      active_quizzes AS (
        SELECT q.id, COALESCE(q.stable_id, q.id) AS stable_id, q.required_for_completion
        FROM quizzes q LEFT JOIN course_modules m ON m.id = q.module_id
        WHERE COALESCE(m.course_id, q.course_id) = (SELECT content_id FROM analytics_scope)
      ),
      lesson_history AS (
        SELECT lp.user_id, active.id AS lesson_id, MAX(lp.completed_at) AS completed_at
        FROM eligible e JOIN lesson_progress lp ON lp.user_id = e.id
        JOIN lessons previous ON previous.id = lp.lesson_id
        JOIN course_modules m ON m.id = previous.module_id JOIN courses c ON c.id = m.course_id
        JOIN active_lessons active ON active.stable_id = COALESCE(previous.stable_id, previous.id)
        CROSS JOIN analytics_scope scope
        LEFT JOIN course_learning_state state ON state.user_id = lp.user_id AND state.course_id = scope.logical_id
        WHERE (c.id = scope.logical_id OR c.logical_course_id = scope.logical_id)
          AND (scope.version_id IS NULL OR state.target_version_id IS NOT scope.version_id OR previous.id = active.id)
        GROUP BY lp.user_id, active.id
      ),
      watch_history AS (
        SELECT wp.user_id, active.id AS lesson_id, MAX(wp.updated_at) AS activity_at
        FROM eligible e JOIN lesson_watch_progress wp ON wp.user_id = e.id
        JOIN lessons previous ON previous.id = wp.lesson_id
        JOIN course_modules m ON m.id = previous.module_id JOIN courses c ON c.id = m.course_id
        JOIN active_lessons active ON active.stable_id = COALESCE(previous.stable_id, previous.id)
        CROSS JOIN analytics_scope scope
        LEFT JOIN course_learning_state state ON state.user_id = wp.user_id AND state.course_id = scope.logical_id
        WHERE (c.id = scope.logical_id OR c.logical_course_id = scope.logical_id)
          AND (scope.version_id IS NULL OR state.target_version_id IS NOT scope.version_id OR previous.id = active.id)
        GROUP BY wp.user_id, active.id
      ),
      quiz_history AS (
        SELECT a.user_id, active.id AS quiz_id, a.score, a.passed, a.submitted_at,
          a.rowid AS attempt_order, active.required_for_completion
        FROM eligible e JOIN quiz_attempts a ON a.user_id = e.id
        JOIN quizzes previous ON previous.id = a.quiz_id
        LEFT JOIN course_modules m ON m.id = previous.module_id JOIN courses c ON c.id = COALESCE(m.course_id, previous.course_id)
        JOIN active_quizzes active ON active.stable_id = COALESCE(previous.stable_id, previous.id)
        CROSS JOIN analytics_scope scope
        LEFT JOIN course_learning_state state ON state.user_id = a.user_id AND state.course_id = scope.logical_id
        WHERE (c.id = scope.logical_id OR c.logical_course_id = scope.logical_id)
          AND (scope.version_id IS NULL OR state.target_version_id IS NOT scope.version_id OR previous.id = active.id)
      )`,
  };
}

function courseAnalyticsLearners(context, learnerRows, lessons, quizzes) {
  const progressByUser = new Map();
  const learnerIds = learnerRows.map((learner) => learner.id);
  if (!learnerIds.length) return [];
  const history = courseAnalyticsHistory(context,
    `SELECT id FROM users WHERE id IN (${learnerIds.map(() => '?').join(',')})`, learnerIds);
  for (const row of db.prepare(`${history.sql}
    SELECT user_id, lesson_id, completed_at FROM lesson_history
  `).all(...history.parameters)) {
    const entries = progressByUser.get(row.user_id) ?? new Map();
    entries.set(row.lesson_id, row.completed_at);
    progressByUser.set(row.user_id, entries);
  }

  const quizResultsByUser = new Map();
  for (const row of db.prepare(`${history.sql}, ranked_attempts AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY user_id, quiz_id ORDER BY submitted_at DESC, attempt_order DESC) AS recency
      FROM quiz_history
    )
    SELECT user_id, quiz_id, COUNT(*) AS attempts, MAX(score) AS highest_score, MAX(passed) AS passed,
      MAX(CASE WHEN recency = 1 THEN score END) AS latest_score,
      MAX(CASE WHEN recency = 1 THEN passed END) AS latest_passed, MAX(submitted_at) AS latest_submitted_at
    FROM ranked_attempts GROUP BY user_id, quiz_id
  `).all(...history.parameters)) {
    const entries = quizResultsByUser.get(row.user_id) ?? new Map();
    entries.set(row.quiz_id, row);
    quizResultsByUser.set(row.user_id, entries);
  }

  return learnerRows.map((learner) => {
    const completedLessons = progressByUser.get(learner.id) ?? new Map();
    const quizResults = quizResultsByUser.get(learner.id) ?? new Map();
    const lessonProgress = lessons.map((lesson) => ({
      id: lesson.id,
      title: lesson.title,
      moduleTitle: lesson.module_title,
      completedAt: completedLessons.get(lesson.id) ?? null,
      completed: completedLessons.has(lesson.id),
    }));
    const quizProgress = quizzes.map((quiz) => {
      const result = quizResults.get(quiz.id);
      return {
        id: quiz.id,
        title: quiz.title,
        moduleTitle: quiz.module_title,
        passMark: quiz.pass_mark,
        requiredForCompletion: Boolean(quiz.required_for_completion),
        attempts: result?.attempts ?? 0,
        highestScore: result?.highest_score ?? null,
        latestScore: result?.latest_score ?? null,
        latestPassed: result ? Boolean(result.latest_passed) : null,
        passed: result ? Boolean(result.passed) : false,
        latestSubmittedAt: result?.latest_submitted_at ?? null,
      };
    });
    const completedLessonCount = lessonProgress.filter((lesson) => lesson.completed).length;
    const passedQuizCount = quizProgress.filter((quiz) => quiz.requiredForCompletion && quiz.passed).length;
    const requiredItems = lessons.length + quizzes.filter((quiz) => quiz.required_for_completion).length;
    const completedItems = completedLessonCount + passedQuizCount;
    const progress = requiredItems ? Math.round((completedItems / requiredItems) * 100) : 0;
    const activityDates = [
      ...lessonProgress.map((lesson) => lesson.completedAt),
      ...quizProgress.map((quiz) => quiz.latestSubmittedAt),
    ].filter(Boolean);
    const lastActivityAt = activityDates.reduce((latest, date) => !latest || date > latest ? date : latest, null);
    return {
      id: learner.id,
      username: learner.username,
      disabled: Boolean(learner.disabled),
      enrolledAt: learner.enrolled_at,
      assignedAt: learner.granted_at,
      completedLessonCount,
      lessonCount: lessons.length,
      passedQuizCount,
      quizCount: quizzes.length,
      progress,
      completed: requiredItems > 0 && completedItems === requiredItems,
      started: completedItems > 0 || quizProgress.some((quiz) => quiz.attempts > 0),
      lastActivityAt,
      lessonProgress,
      quizProgress,
    };
  });
}

function courseAnalyticsLearnerSummaries(context, learnerRows, lessons, quizzes) {
  const learnerIds = learnerRows.map((learner) => learner.id);
  const lessonTotalsByUser = new Map();
  const watchTotalsByUser = new Map();
  const quizTotalsByUser = new Map();
  if (learnerIds.length) {
    const learnerPlaceholders = learnerIds.map(() => '?').join(',');
    const history = courseAnalyticsHistory(context, `SELECT id FROM users WHERE id IN (${learnerPlaceholders})`, learnerIds);
    for (const row of db.prepare(`${history.sql}
      SELECT user_id, COUNT(*) AS completed_lessons, MAX(completed_at) AS latest_completed_at
      FROM lesson_history GROUP BY user_id
    `).all(...history.parameters)) lessonTotalsByUser.set(row.user_id, row);
    for (const row of db.prepare(`${history.sql}
      SELECT user_id, MAX(activity_at) AS latest_watch_at
      FROM watch_history GROUP BY user_id
    `).all(...history.parameters)) watchTotalsByUser.set(row.user_id, row);
    for (const row of db.prepare(`${history.sql}, quiz_by_user AS (
        SELECT user_id, quiz_id, COUNT(*) AS attempts, MAX(passed) AS passed,
          MAX(required_for_completion) AS required_for_completion, MAX(submitted_at) AS latest_submitted_at
        FROM quiz_history GROUP BY user_id, quiz_id
      )
      SELECT user_id, SUM(attempts) AS attempts,
        SUM(CASE WHEN required_for_completion = 1 THEN passed ELSE 0 END) AS passed_quizzes,
        MAX(latest_submitted_at) AS latest_submitted_at
      FROM quiz_by_user GROUP BY user_id
    `).all(...history.parameters)) quizTotalsByUser.set(row.user_id, row);
  }

  const requiredItems = lessons.length + quizzes.filter((quiz) => quiz.required_for_completion).length;
  return learnerRows.map((learner) => {
    const lessonTotals = lessonTotalsByUser.get(learner.id);
    const watchTotals = watchTotalsByUser.get(learner.id);
    const quizTotals = quizTotalsByUser.get(learner.id);
    const completedLessonCount = lessonTotals?.completed_lessons ?? 0;
    const passedQuizCount = quizTotals?.passed_quizzes ?? 0;
    const completedItems = completedLessonCount + passedQuizCount;
    const activityDates = [lessonTotals?.latest_completed_at, watchTotals?.latest_watch_at, quizTotals?.latest_submitted_at].filter(Boolean);
    const lastActivityAt = activityDates.reduce((latest, date) => !latest || date > latest ? date : latest, null);
    return {
      id: learner.id,
      username: learner.username,
      disabled: Boolean(learner.disabled),
      enrolledAt: learner.enrolled_at,
      assignedAt: learner.granted_at,
      completedLessonCount,
      lessonCount: lessons.length,
      passedQuizCount,
      quizCount: quizzes.length,
      progress: requiredItems ? Math.round((completedItems / requiredItems) * 100) : 0,
      completed: requiredItems > 0 && completedItems === requiredItems,
      started: completedItems > 0 || (quizTotals?.attempts ?? 0) > 0 || Boolean(watchTotals),
      lastActivityAt,
    };
  });
}

function courseAnalyticsContext(courseParam) {
  const courseId = logicalCourseId(courseParam) || courseParam;
  const catalogCourse = canonicalCourse(courseId);
  if (!catalogCourse) fail(404, 'Course not found.', 'not_found');
  const latestPublishedVersion = publishedVersion(courseId);
  // Analytics follow the version currently available to learners without creating an editable draft.
  const course = latestPublishedVersion
    ? db.prepare('SELECT * FROM courses WHERE id = ?').get(latestPublishedVersion.storage_course_id)
    : catalogCourse;
  return { courseId, catalogCourse, course, version: latestPublishedVersion };
}

function courseAnalyticsContent(courseId) {
  const lessons = db.prepare(`
    SELECT l.id, l.title, l.position, m.id AS module_id, m.title AS module_title, m.position AS module_position
    FROM lessons l JOIN course_modules m ON m.id = l.module_id
    WHERE m.course_id = ? ORDER BY m.position, m.id, l.position, l.id
  `).all(courseId);
  const quizzes = db.prepare(`
    SELECT q.id, q.title, q.pass_mark, q.required_for_completion, m.id AS module_id,
      COALESCE(m.title, 'Final exam') AS module_title, COALESCE(m.position, 2147483647) AS module_position
    FROM quizzes q LEFT JOIN course_modules m ON m.id = q.module_id
    WHERE COALESCE(m.course_id, q.course_id) = ?
    ORDER BY CASE WHEN q.course_id IS NULL THEN 0 ELSE 1 END, m.position, m.id, q.id
  `).all(courseId);
  return { lessons, quizzes };
}

courseRouter.get('/manage/courses/:courseId/analytics/learners/:learnerId', requireStaff, (req, res) => {
  const context = courseAnalyticsContext(req.params.courseId);
  const { courseId, course } = context;
  const learner = db.prepare(`
    SELECT u.id, u.username, u.disabled, e.enrolled_at, g.granted_at
    FROM users u
    LEFT JOIN enrollments e ON e.course_id = ? AND e.user_id = u.id
    LEFT JOIN course_grants g ON g.course_id = ? AND g.user_id = u.id
    WHERE u.id = ? AND u.role = 'learner' AND (e.user_id IS NOT NULL OR g.user_id IS NOT NULL)
  `).get(courseId, courseId, req.params.learnerId);
  if (!learner) fail(404, 'Learner activity not found.', 'not_found');
  const { lessons, quizzes } = courseAnalyticsContent(course.id);
  const [learnerDetails] = courseAnalyticsLearners(context, [learner], lessons, quizzes);
  res.json({ lessonProgress: learnerDetails.lessonProgress, quizProgress: learnerDetails.quizProgress });
});

courseRouter.get('/manage/courses/:courseId/analytics', requireStaff, (req, res) => {
  if (req.query.learnersOnly !== undefined && req.query.learnersOnly !== '1') {
    fail(400, 'Learner-only analytics requests must set learnersOnly=1.', 'validation_error');
  }
  const learnersOnly = req.query.learnersOnly === '1';
  const context = courseAnalyticsContext(req.params.courseId);
  const { courseId, catalogCourse, course } = context;
  const pageSize = 50;
  const eligibleLearners = `SELECT u.id, u.username, u.disabled FROM (
    SELECT user_id AS id FROM enrollments WHERE course_id = ?
    UNION SELECT user_id FROM course_grants WHERE course_id = ?
  ) member CROSS JOIN users u ON u.id = member.id WHERE u.role = 'learner'`;
  const learnerTotals = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(disabled), 0) AS disabled_count
    FROM (${eligibleLearners})`).get(courseId, courseId);
  const { page, pageSize: responsePageSize, offset } = paginationWindow(learnerTotals.total, req.query.page, pageSize);
  const learnerRows = db.prepare(`
    WITH eligible AS (${eligibleLearners})
    SELECT eligible.id, eligible.username, eligible.disabled, e.enrolled_at, g.granted_at
    FROM eligible
    LEFT JOIN enrollments e ON e.course_id = ? AND e.user_id = eligible.id
    LEFT JOIN course_grants g ON g.course_id = ? AND g.user_id = eligible.id
    ORDER BY eligible.username COLLATE NOCASE, eligible.id ASC LIMIT ? OFFSET ?
  `).all(courseId, courseId, courseId, courseId, responsePageSize, offset);
  const { lessons, quizzes } = courseAnalyticsContent(course.id);
  const learners = courseAnalyticsLearnerSummaries(context, learnerRows, lessons, quizzes);

  // Page changes need learner details only; avoid recalculating course-wide metrics.
  if (learnersOnly) {
    return res.json({
      learners,
      page,
      pageSize: responsePageSize,
      learnerCount: learnerTotals.total,
      disabledLearnerCount: learnerTotals.disabled_count,
    });
  }

  const requiredItemCount = lessons.length + quizzes.filter((quiz) => quiz.required_for_completion).length;
  const history = courseAnalyticsHistory(context, eligibleLearners, [courseId, courseId]);
  const globalProgress = db.prepare(`${history.sql},
    lesson_by_user AS (
      SELECT lp.user_id, COUNT(*) AS lesson_completions
      FROM lesson_history lp GROUP BY lp.user_id
    ),
    watched_lessons_by_user AS (
      SELECT user_id, COUNT(*) AS watched_lessons
      FROM watch_history GROUP BY user_id
    ),
    quiz_by_user AS (
      SELECT a.user_id, a.quiz_id, COUNT(*) AS attempts, MAX(a.passed) AS passed,
        MAX(a.required_for_completion) AS required_for_completion
      FROM quiz_history a GROUP BY a.user_id, a.quiz_id
    ),
    quiz_totals_by_user AS (
      SELECT user_id, SUM(CASE WHEN required_for_completion = 1 THEN passed ELSE 0 END) AS passed_quizzes,
        SUM(attempts) AS quiz_attempts
      FROM quiz_by_user GROUP BY user_id
    ),
    learner_progress AS (
      SELECT e.id,
        COALESCE(l.lesson_completions, 0) AS lesson_completions,
        COALESCE(w.watched_lessons, 0) AS watched_lessons,
        COALESCE(q.passed_quizzes, 0) AS passed_quizzes,
        COALESCE(q.quiz_attempts, 0) AS quiz_attempts
      FROM eligible e
      LEFT JOIN lesson_by_user l ON l.user_id = e.id
      LEFT JOIN watched_lessons_by_user w ON w.user_id = e.id
      LEFT JOIN quiz_totals_by_user q ON q.user_id = e.id
    )
    SELECT
      COALESCE(SUM(CASE WHEN lesson_completions + passed_quizzes > 0 OR quiz_attempts > 0 OR watched_lessons > 0 THEN 1 ELSE 0 END), 0) AS started_count,
      COALESCE(SUM(CASE WHEN ? > 0 AND lesson_completions + passed_quizzes = ? THEN 1 ELSE 0 END), 0) AS completed_count,
      ROUND(AVG(CASE WHEN ? > 0 THEN ROUND((lesson_completions + passed_quizzes) * 100.0 / ?) ELSE 0 END)) AS average_progress,
      COALESCE(SUM(lesson_completions), 0) AS lesson_completions,
      COALESCE(SUM(quiz_attempts), 0) AS quiz_attempts
    FROM learner_progress
  `).get(...history.parameters,
    requiredItemCount, requiredItemCount, requiredItemCount, requiredItemCount);

  const lessonCompletionCounts = db.prepare(`${history.sql}
    SELECT l.id, COUNT(lp.user_id) AS completed_count
    FROM active_lessons l LEFT JOIN lesson_history lp ON lp.lesson_id = l.id
    GROUP BY l.id
  `).all(...history.parameters);
  const lessonCompletionById = new Map(lessonCompletionCounts.map((row) => [row.id, row.completed_count]));
  const quizTotals = db.prepare(`${history.sql},
    learner_quiz AS (
      SELECT a.quiz_id, a.user_id, COUNT(*) AS attempts, MAX(a.passed) AS passed, AVG(a.score) AS average_score
      FROM quiz_history a GROUP BY a.quiz_id, a.user_id
    )
    SELECT q.id,
      COALESCE(SUM(lq.attempts), 0) AS attempts,
      COUNT(lq.user_id) AS learners_attempted,
      COALESCE(SUM(lq.passed), 0) AS learners_passed,
      CASE WHEN SUM(lq.attempts) > 0 THEN ROUND(SUM(lq.average_score * lq.attempts) / SUM(lq.attempts)) ELSE NULL END AS average_score
    FROM active_quizzes q LEFT JOIN learner_quiz lq ON lq.quiz_id = q.id GROUP BY q.id
  `).all(...history.parameters);
  const quizTotalsById = new Map(quizTotals.map((row) => [row.id, row]));

  const lessonMetrics = lessons.map((lesson) => {
    const completedCount = lessonCompletionById.get(lesson.id) ?? 0;
    return { id: lesson.id, title: lesson.title, moduleTitle: lesson.module_title, completedCount,
      completionRate: learnerTotals.total ? Math.round((completedCount / learnerTotals.total) * 100) : null };
  });
  const quizMetrics = quizzes.map((quiz) => {
    const totals = quizTotalsById.get(quiz.id) ?? { attempts: 0, learners_attempted: 0, learners_passed: 0, average_score: null };
    return { id: quiz.id, title: quiz.title, moduleTitle: quiz.module_title, passMark: quiz.pass_mark,
      requiredForCompletion: Boolean(quiz.required_for_completion),
      attempts: totals.attempts, learnersAttempted: totals.learners_attempted, learnersPassed: totals.learners_passed,
      participationRate: learnerTotals.total ? Math.round((totals.learners_attempted / learnerTotals.total) * 100) : null,
      passRate: totals.learners_attempted ? Math.round((totals.learners_passed / totals.learners_attempted) * 100) : null,
      averageScore: totals.average_score };
  });
  const summary = {
    learnerCount: learnerTotals.total,
    disabledLearnerCount: learnerTotals.disabled_count,
    startedLearnerCount: globalProgress.started_count,
    completedLearnerCount: globalProgress.completed_count,
    completionRate: learnerTotals.total ? Math.round((globalProgress.completed_count / learnerTotals.total) * 100) : null,
    averageProgress: learnerTotals.total ? globalProgress.average_progress : null,
    lessonCount: lessons.length,
    quizCount: quizzes.length,
    lessonCompletions: globalProgress.lesson_completions,
    quizAttempts: globalProgress.quiz_attempts,
  };
  res.json({
    course: { id: courseId, title: catalogCourse.title, category: catalogCourse.category, status: catalogCourse.status, visibility: catalogCourse.visibility },
    summary,
    lessonMetrics,
    quizMetrics,
    learners,
    page,
    pageSize: responsePageSize,
  });
});

courseRouter.post('/courses/:courseId/enroll', (req, res) => {
  // Keep eligibility, enrollment, and initial learning state in one transaction.
  const enroll = db.transaction(() => {
    const course = requireCourseViewer(req.params.courseId, req.currentUser);
    // Staff can preview course content, but enrollment represents learner activity.
    if (req.currentUser.role !== 'learner') fail(403, 'Only learners can enroll in courses.', 'forbidden');
    if (!canLearnerAccess(course, req.currentUser) || course.status !== 'published') fail(403, 'You do not have access to this course.', 'course_access_denied');
    return enrollLearner(course.id, req.currentUser.id);
  });
  const created = enroll.immediate();
  // A successful retry is not a newly created enrollment resource.
  res.status(created ? 201 : 200).json({ ok: true });
});

courseRouter.post('/manage/courses', requireStaff, (req, res) => {
  const body = requireObjectBody(req.body, 'Course details');
  const title = textField(body.title ?? 'Untitled course', 'Course title', 160, { required: true });
  const description = textField(body.description, 'Description', 6000);
  const category = textField(body.category ?? 'General', 'Category', 100, { required: true });
  const visibility = body.visibility === undefined ? 'public' : body.visibility;
  if (!['public', 'private'].includes(visibility)) fail(400, 'Visibility must be public or private.', 'validation_error');
  const id = randomUUID();
  // Include response reads in the create transaction so a failed read leaves no partial creation.
  const createCourse = db.transaction(() => {
    db.prepare(`INSERT INTO courses (id, title, description, category, visibility, status, created_by, updated_by)
      VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)`)
      .run(id, title, description, category, visibility, req.currentUser.id, req.currentUser.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.created', entityType: 'course', entityId: id,
      summary: `Created course: ${title}`, details: { category, visibility, status: 'draft' } });
    if (!auditId) fail(500, 'Course could not be created because the audit log is unavailable.', 'audit_unavailable');
    return getCoursePayload(db.prepare('SELECT * FROM courses WHERE id = ?').get(id), req.currentUser, { includeAnswers: true });
  });
  const course = createCourse.immediate();
  res.status(201).json({ course });
});

function courseForGroupManagement(courseRef, user) {
  if (!user || !['admin', 'moderator'].includes(user.role)) fail(403, 'You do not have permission to manage course groups.', 'forbidden');
  const id = logicalCourseId(courseRef);
  const course = id ? canonicalCourse(id) : null;
  if (!course) fail(404, 'Course not found.', 'not_found');
  return { id, course };
}

courseRouter.get('/manage/course-groups', requireStaff, (req, res) => {
  const rows = db.prepare(`SELECT g.id AS group_id, g.name, g.description, g.created_by, g.created_at,
      gc.course_id, COALESCE(draft.title, c.title) AS course_title,
      COALESCE(draft.category, c.category) AS course_category,
      COALESCE(draft.status, c.status) AS course_status
    FROM course_groups g
    LEFT JOIN course_group_courses gc ON gc.group_id = g.id
    LEFT JOIN courses c ON c.id = gc.course_id
    LEFT JOIN course_revisions revision ON revision.course_id = c.id
    LEFT JOIN courses draft ON draft.id = revision.revision_course_id
    ORDER BY g.name COLLATE NOCASE, g.id, course_title COLLATE NOCASE, gc.course_id`).all();
  const groupsById = new Map();
  for (const row of rows) {
    let group = groupsById.get(row.group_id);
    if (!group) {
      group = {
        id: row.group_id,
        name: row.name,
        description: row.description,
        createdBy: row.created_by,
        createdAt: row.created_at,
        courses: [],
      };
      groupsById.set(group.id, group);
    }
    if (row.course_id) group.courses.push({
      id: row.course_id,
      title: row.course_title,
      category: row.course_category,
      status: row.course_status,
    });
  }
  res.json({ groups: [...groupsById.values()] });
});

courseRouter.post('/manage/course-groups', requireStaff, (req, res) => {
  const body = requireObjectBody(req.body, 'Course group details');
  const name = textField(body.name, 'Group name', 120, { required: true });
  const description = textField(body.description, 'Description', 1000);
  const id = randomUUID();
  const createGroup = db.transaction(() => {
    if (db.prepare('SELECT 1 FROM course_groups WHERE name = ? COLLATE NOCASE').get(name)) {
      fail(409, 'A course group with this name already exists.', 'course_group_exists');
    }
    db.prepare(`INSERT INTO course_groups (id, name, description, created_by)
      VALUES (?, ?, ?, ?)`).run(id, name, description, req.currentUser.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.group.created', entityType: 'course_group', entityId: id,
      summary: `Created course group ${name}` });
    if (!auditId) fail(500, 'The group could not be created because the audit log is unavailable.', 'audit_unavailable');
    return db.prepare(`SELECT id, name, description, created_by, created_at
      FROM course_groups WHERE id = ?`).get(id);
  });
  const group = createGroup.immediate();
  res.status(201).json({ group: {
    id: group.id,
    name: group.name,
    description: group.description,
    createdBy: group.created_by,
    createdAt: group.created_at,
    courses: [],
  } });
});

courseRouter.put('/manage/course-groups/:groupId/courses/:courseId', requireStaff, (req, res) => {
  const assignCourse = db.transaction(() => {
    const group = db.prepare('SELECT id, name FROM course_groups WHERE id = ?').get(req.params.groupId);
    if (!group) fail(404, 'Course group not found.', 'not_found');
    const { id: courseId, course } = courseForGroupManagement(req.params.courseId, req.currentUser);
    if (db.prepare('SELECT 1 FROM course_group_courses WHERE group_id = ? AND course_id = ?').get(group.id, courseId)) {
      fail(409, 'This course is already in the group.', 'course_group_course_exists');
    }
    db.prepare(`INSERT INTO course_group_courses (group_id, course_id, added_by)
      VALUES (?, ?, ?)`).run(group.id, courseId, req.currentUser.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.group.course_added', entityType: 'course_group', entityId: group.id,
      summary: `Added ${course.title} to course group ${group.name}`, details: { courseId } });
    if (!auditId) fail(500, 'The course could not be added because the audit log is unavailable.', 'audit_unavailable');
    return { id: courseId, title: course.title, category: course.category, status: course.status };
  });
  const course = assignCourse.immediate();
  res.status(201).json({ course });
});

courseRouter.delete('/manage/course-groups/:groupId/courses/:courseId', requireStaff, (req, res) => {
  const removeCourse = db.transaction(() => {
    const group = db.prepare('SELECT id, name FROM course_groups WHERE id = ?').get(req.params.groupId);
    if (!group) fail(404, 'Course group not found.', 'not_found');
    const { id: courseId, course } = courseForGroupManagement(req.params.courseId, req.currentUser);
    const result = db.prepare('DELETE FROM course_group_courses WHERE group_id = ? AND course_id = ?').run(group.id, courseId);
    if (!result.changes) fail(404, 'This course is not in the group.', 'not_found');
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.group.course_removed', entityType: 'course_group', entityId: group.id,
      summary: `Removed ${course.title} from course group ${group.name}`, details: { courseId } });
    if (!auditId) fail(500, 'The course could not be removed because the audit log is unavailable.', 'audit_unavailable');
  });
  removeCourse.immediate();
  res.status(204).end();
});

courseRouter.patch('/manage/courses/:courseId', requireStaff, (req, res) => {
  const body = requireObjectBody(req.body, 'Course changes');
  // Build the editor payload before commit so a read failure rolls back the save and audit entry.
  function buildEditorPayload(course, storageCourseId) {
    return getCoursePayload(course, req.currentUser, {
      includeAnswers: true,
      ...(storageCourseId ? { storageCourseId } : {}),
    });
  }

  const saveCourse = db.transaction(() => {
    const current = requireCourseManager(req.params.courseId, req.currentUser);
    const title = body.title === undefined ? current.title : textField(body.title, 'Course title', 160, { required: true });
    const description = body.description === undefined ? current.description : textField(body.description, 'Description', 6000);
    const category = body.category === undefined ? current.category : textField(body.category, 'Category', 100, { required: true });
    const visibility = body.visibility === undefined ? current.visibility : body.visibility;
    const status = body.status === undefined ? current.status : body.status;
    const completionWindowDays = body.completionWindowDays === undefined ? (current.completion_window_days ?? null) : body.completionWindowDays;
    const requiresRecompletion = body.requiresRecompletion === undefined ? false : booleanField(body.requiresRecompletion, 'Recompletion option');
    if (!['public', 'private'].includes(visibility)) fail(400, 'Visibility must be public or private.', 'validation_error');
    if (!['draft', 'published', 'archived'].includes(status)) fail(400, 'Choose a valid course status.', 'validation_error');
    if (completionWindowDays !== null && (!Number.isSafeInteger(completionWindowDays) || completionWindowDays < 1 || completionWindowDays > 3650)) {
      fail(400, 'Completion time must be between 1 and 3,650 days, or left blank.', 'validation_error');
    }
    const logicalId = current.logical_course_id || current.id;
    const revision = db.prepare('SELECT * FROM course_revisions WHERE course_id = ?').get(logicalId);
    const reviewPending = revision?.review_status === 'in_review';
    if (reviewPending && status !== 'published') {
      fail(409, 'This revision is awaiting review. Course content is locked until the review is decided.', 'review_pending');
    }
    const canonical = canonicalCourse(logicalId);
    if (!canonical) fail(404, 'Course not found.', 'not_found');
    if (visibility === 'private' && db.prepare(`SELECT 1 FROM learning_path_courses pc JOIN learning_paths p ON p.id = pc.path_id
      WHERE pc.course_id = ? AND p.status = 'published' AND p.self_enrollment = 1 LIMIT 1`).get(logicalId)) {
      fail(409, 'This course is in a self-enrollable path. Remove it from that path before making it private.', 'course_in_public_self_enrollment_path');
    }
    if (status === 'published') {
      const changeNote = body.changeNote === undefined ? '' : textField(body.changeNote, 'Publication note', 500);
      if (revision?.review_status === 'in_review' && revision.submitted_by === req.currentUser.id) {
        fail(409, 'This revision is awaiting independent review. A different staff member must approve it.', 'review_pending');
      }
      const contentChangedDuringReview = title !== current.title || description !== current.description
        || category !== current.category || visibility !== current.visibility
        || completionWindowDays !== (current.completion_window_days ?? null);
      if (reviewPending && contentChangedDuringReview) {
        fail(409, 'This revision is awaiting review. Course content is locked until the review is decided.', 'review_pending');
      }
      db.prepare(`UPDATE courses SET title = ?, description = ?, category = ?, visibility = ?, completion_window_days = ?,
        updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(title, description, category, visibility, completionWindowDays, req.currentUser.id, current.id);
      const readyCourse = db.prepare('SELECT * FROM courses WHERE id = ?').get(current.id);
      assertPublishable(readyCourse.id);
      const version = publishRevision(logicalId, req.currentUser, {
        requiresRecompletion,
        changeNote,
      });
      if (!version) fail(404, 'Course could not be published.', 'not_found');
      const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.published', entityType: 'course', entityId: logicalId,
        summary: `Published ${title} as version ${version.version_number}`, details: { versionId: version.id, version: version.version_number, requiresRecompletion } });
      if (!auditId) fail(500, 'Course could not be published because the audit log is unavailable.', 'audit_unavailable');
      const updated = db.prepare('SELECT * FROM courses WHERE id = ?').get(logicalId);
      const contentCourse = db.prepare('SELECT * FROM courses WHERE id = ?').get(version.storage_course_id);
      return { course: buildEditorPayload(updated, contentCourse.id) };
    }
    if (status === 'archived' && db.prepare("SELECT 1 FROM learning_path_courses pc JOIN learning_paths p ON p.id = pc.path_id WHERE pc.course_id = ? AND p.status = 'published' LIMIT 1").get(logicalId)) {
      fail(409, 'Remove this course from published learning paths before archiving it.', 'course_in_published_path');
    }
    const nextValues = { title, description, category, visibility, completion_window_days: completionWindowDays };
    const changedFields = Object.keys(nextValues).filter((field) => current[field] !== nextValues[field]);
    let updated = current;
    if (changedFields.length) {
      db.prepare(`UPDATE courses SET title = ?, description = ?, category = ?, visibility = ?, completion_window_days = ?,
          updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(title, description, category, visibility, completionWindowDays, req.currentUser.id, current.id);
      updated = db.prepare('SELECT * FROM courses WHERE id = ?').get(current.id);
      const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.updated', entityType: 'course', entityId: logicalId,
        summary: `Updated course revision: ${title}`,
        details: { changedFields, category, visibility, status } });
      if (!auditId) fail(500, 'Course could not be updated because the audit log is unavailable.', 'audit_unavailable');
    }
    const unpublish = status === 'draft' && body.unpublish === true;
    if (status === 'archived' || unpublish || (status === 'draft' && canonical.status === 'archived')) {
      db.prepare(`UPDATE courses SET status = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(status, req.currentUser.id, logicalId);
      const auditId = writeAuditLog({ actor: req.currentUser, action: status === 'archived' ? 'course.archived' : 'course.unpublished',
        entityType: 'course', entityId: logicalId, summary: `${status === 'archived' ? 'Archived' : 'Unpublished'} ${canonical.title}` });
      if (!auditId) fail(500, 'Course status could not be changed because the audit log is unavailable.', 'audit_unavailable');
    }
    return { course: buildEditorPayload(updated) };
  });
  const { course } = saveCourse.immediate();
  res.json({ course });
});

courseRouter.delete('/manage/courses/:courseId', requireStaff, async (req, res) => {
  const deleteCourse = db.transaction(() => {
    const course = canonicalCourse(req.params.courseId);
    if (!course) fail(404, 'Course not found.', 'not_found');
    if (course.status !== 'archived') fail(409, 'Archive this course before permanently deleting it.', 'archive_required');
    const directory = courseFileDirectory(course.id);
    db.prepare('DELETE FROM courses WHERE id = ?').run(course.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.deleted', entityType: 'course', entityId: course.id,
      summary: `Permanently deleted course: ${course.title}` });
    if (!auditId) fail(500, 'Course could not be deleted because the audit log is unavailable.', 'audit_unavailable');
    return { courseId: course.id, directory };
  });
  const { courseId, directory } = deleteCourse.immediate();
  try {
    await fs.promises.rm(directory, { recursive: true, force: true });
  } catch (error) {
    writeSystemLog('error', 'media', 'Course records were deleted but media cleanup failed', {
      courseId,
      errorName: String(error?.name || 'Error').slice(0, 100),
      errorCode: typeof error?.code === 'string' ? error.code.slice(0, 100) : undefined,
    });
  }
  res.status(204).end();
});

courseRouter.post('/manage/courses/:courseId/modules', requireStaff, (req, res) => {
  const title = textField(req.body?.title, 'Module title', 160, { required: true });
  const id = randomUUID();
  const createModule = db.transaction(() => {
    const course = requireEditableCourseManager(req.params.courseId, req.currentUser);
    const position = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM course_modules WHERE course_id = ?').get(course.id).next;
    db.prepare('INSERT INTO course_modules (id, course_id, title, position) VALUES (?, ?, ?, ?)').run(id, course.id, title, position);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, course.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.module_created', entityType: 'module', entityId: id,
      summary: `Added module "${title}" to ${course.title}`, details: { courseId: course.id } });
    if (!auditId) fail(500, 'Module could not be created because the audit log is unavailable.', 'audit_unavailable');
    return { courseId: course.id, position };
  });
  const { courseId, position } = createModule.immediate();
  res.status(201).json({ module: { id, courseId, title, position } });
});

courseRouter.patch('/manage/modules/:moduleId', requireStaff, (req, res) => {
  const module = moduleCourse(req.params.moduleId);
  if (!module) fail(404, 'Module not found.', 'not_found');
  requireEditableCourseManager(module.id, req.currentUser);
  const title = textField(req.body?.title, 'Module title', 160, { required: true });
  const updateModule = db.transaction(() => {
    const current = moduleCourse(req.params.moduleId);
    if (!current) fail(404, 'Module not found.', 'not_found');
    requireEditableCourseManager(current.id, req.currentUser);
    if (current.module_title === title) return null;
    db.prepare('UPDATE course_modules SET title = ? WHERE id = ?').run(title, current.module_id);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, current.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.module_updated', entityType: 'module', entityId: current.module_id,
      summary: `Renamed a module in ${current.title} to "${title}"`, details: { courseId: current.id } });
    if (!auditId) fail(500, 'Module could not be renamed because the audit log is unavailable.', 'audit_unavailable');
    return current;
  });
  updateModule.immediate();
  res.json({ ok: true });
});

courseRouter.delete('/manage/modules/:moduleId', requireStaff, async (req, res) => {
  const deleteModule = db.transaction(() => {
    const module = moduleCourse(req.params.moduleId);
    if (!module) fail(404, 'Module not found.', 'not_found');
    requireEditableCourseManager(module.id, req.currentUser);
    const media = db.prepare(`SELECT mf.id, mf.file_name FROM media_files mf WHERE mf.course_id = ? AND mf.id IN (
      SELECT l.media_id FROM lessons l WHERE l.module_id = ? AND l.media_id IS NOT NULL
    )`).all(module.id, module.module_id);
    const documents = db.prepare(`
      SELECT lr.id, lr.file_name FROM lesson_resources lr JOIN lessons l ON l.id = lr.lesson_id
      WHERE l.module_id = ? AND lr.resource_type = 'document'
    `).all(module.module_id);
    const captions = db.prepare(`
      SELECT lc.id, lc.file_name FROM lesson_captions lc JOIN lessons l ON l.id = lc.lesson_id
      WHERE l.module_id = ?
    `).all(module.module_id);
    db.prepare('DELETE FROM course_modules WHERE id = ?').run(module.module_id);
    if (media.length) {
      // Reuse one row-delete statement for every video attached to the module.
      const deleteMedia = db.prepare('DELETE FROM media_files WHERE id = ?');
      for (const item of media) deleteMedia.run(item.id);
    }
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, module.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.module_deleted', entityType: 'module', entityId: module.module_id,
      summary: `Deleted a module from ${module.title}` });
    if (!auditId) fail(500, 'Module could not be deleted because the audit log is unavailable.', 'audit_unavailable');
    return { module, media, documents, captions };
  });
  const { module, media, documents, captions } = deleteModule.immediate();
  for (const item of media) {
    await removeCourseMediaFile(module.id, item.file_name, 'Module video cleanup failed after module deletion', {
      moduleId: module.module_id,
      mediaId: item.id,
    });
  }
  for (const item of documents) {
    await removeCourseMediaFile(module.id, item.file_name, 'Module document cleanup failed after module deletion', {
      moduleId: module.module_id,
      resourceId: item.id,
    });
  }
  for (const item of captions) {
    await removeCourseMediaFile(module.id, item.file_name, 'Module caption cleanup failed after module deletion', {
      moduleId: module.module_id,
      captionId: item.id,
    });
  }
  res.status(204).end();
});

courseRouter.post('/manage/modules/:moduleId/lessons', requireStaff, (req, res) => {
  const module = moduleCourse(req.params.moduleId);
  if (!module) fail(404, 'Module not found.', 'not_found');
  requireEditableCourseManager(module.id, req.currentUser);
  const title = textField(req.body?.title, 'Lesson title', 160, { required: true });
  const id = randomUUID();
  const createLesson = db.transaction(() => {
    const currentModule = moduleCourse(req.params.moduleId);
    if (!currentModule) fail(404, 'Module not found.', 'not_found');
    requireEditableCourseManager(currentModule.id, req.currentUser);
    const position = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM lessons WHERE module_id = ?').get(currentModule.module_id).next;
    db.prepare('INSERT INTO lessons (id, module_id, title, position) VALUES (?, ?, ?, ?)').run(id, currentModule.module_id, title, position);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, currentModule.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.lesson_created', entityType: 'lesson', entityId: id,
      summary: `Added lesson "${title}"`, details: { courseId: currentModule.id, moduleId: currentModule.module_id } });
    if (!auditId) fail(500, 'Lesson could not be created because the audit log is unavailable.', 'audit_unavailable');
    return { module: currentModule, position };
  });
  const { module: createdInModule, position } = createLesson.immediate();
  res.status(201).json({ lesson: { id, moduleId: createdInModule.module_id, title, position, hasVideo: false } });
});

courseRouter.patch('/manage/lessons/:lessonId', requireStaff, (req, res) => {
  const body = requireObjectBody(req.body, 'Lesson changes');
  const lesson = courseFromLesson(req.params.lessonId);
  if (!lesson) fail(404, 'Lesson not found.', 'not_found');
  requireEditableCourseManager(lesson.id, req.currentUser);
  const requestedTitle = body.title === undefined ? undefined : textField(body.title, 'Lesson title', 160, { required: true });
  const requestedDescription = body.description === undefined ? undefined : textField(body.description, 'Lesson description', 2000);
  const requestedTranscript = body.transcript === undefined ? undefined : textField(body.transcript, 'Lesson transcript', 50000);
  const updateLesson = db.transaction(() => {
    const current = courseFromLesson(req.params.lessonId);
    if (!current) fail(404, 'Lesson not found.', 'not_found');
    requireEditableCourseManager(current.id, req.currentUser);
    const title = requestedTitle === undefined ? current.lesson_title : requestedTitle;
    const description = requestedDescription === undefined ? current.lesson_description : requestedDescription;
    const transcript = requestedTranscript === undefined ? current.lesson_transcript : requestedTranscript;
    const changedFields = [
      title !== current.lesson_title ? 'title' : null,
      description !== current.lesson_description ? 'description' : null,
      transcript !== current.lesson_transcript ? 'transcript' : null,
    ].filter(Boolean);
    if (!changedFields.length) return null;
    db.prepare('UPDATE lessons SET title = ?, description = ?, transcript = ? WHERE id = ?').run(title, description, transcript, current.lesson_id);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, current.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.lesson_updated', entityType: 'lesson', entityId: current.lesson_id,
      summary: `Updated lesson: ${title}`, details: { courseId: current.id, changedFields } });
    if (!auditId) fail(500, 'Lesson could not be updated because the audit log is unavailable.', 'audit_unavailable');
    return { lesson: current, title, changedFields };
  });
  updateLesson.immediate();
  res.json({ ok: true });
});

courseRouter.post('/manage/lessons/:lessonId/resources', requireStaff, (req, res) => {
  const lesson = courseFromLesson(req.params.lessonId);
  if (!lesson) fail(404, 'Lesson not found.', 'not_found');
  requireEditableCourseManager(lesson.id, req.currentUser);
  const title = textField(req.body?.title, 'Resource title', 160, { required: true });
  const rawUrl = textField(req.body?.url, 'Link URL', 2048, { required: true });
  const urlValidation = validateLessonResourceUrl(rawUrl);
  if (urlValidation.error) fail(400, urlValidation.error, 'validation_error');
  const { url } = urlValidation;
  const id = randomUUID();
  const createResource = db.transaction(() => {
    const currentLesson = courseFromLesson(req.params.lessonId);
    if (!currentLesson) fail(404, 'Lesson not found.', 'not_found');
    requireEditableCourseManager(currentLesson.id, req.currentUser);
    const position = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM lesson_resources WHERE lesson_id = ?').get(currentLesson.lesson_id).next;
    db.prepare(`INSERT INTO lesson_resources (id, lesson_id, resource_type, title, href, position)
      VALUES (?, ?, 'link', ?, ?, ?)`).run(id, currentLesson.lesson_id, title, url.href, position);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, currentLesson.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.resource_link_added', entityType: 'lesson', entityId: currentLesson.lesson_id,
      summary: `Added a resource link to ${currentLesson.lesson_title}`, details: { courseId: currentLesson.id, title } });
    if (!auditId) fail(500, 'Resource link could not be added because the audit log is unavailable.', 'audit_unavailable');
    return currentLesson;
  });
  createResource.immediate();
  res.status(201).json({ resource: { id, kind: 'link', title, url: url.href, fileName: null } });
});

courseRouter.delete('/manage/lessons/:lessonId/resources/:resourceId', requireStaff, async (req, res) => {
  const removeResource = db.transaction(() => {
    const lesson = courseFromLesson(req.params.lessonId);
    if (!lesson) fail(404, 'Lesson not found.', 'not_found');
    requireEditableCourseManager(lesson.id, req.currentUser);
    const resource = db.prepare('SELECT * FROM lesson_resources WHERE id = ? AND lesson_id = ?')
      .get(req.params.resourceId, lesson.lesson_id);
    if (!resource) fail(404, 'Lesson resource not found.', 'not_found');
    db.prepare('DELETE FROM lesson_resources WHERE id = ?').run(resource.id);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, lesson.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.resource_removed', entityType: 'lesson', entityId: lesson.lesson_id,
      summary: `Removed a resource from ${lesson.lesson_title}`, details: { courseId: lesson.id, title: resource.title, resourceType: resource.resource_type } });
    if (!auditId) fail(500, 'Resource could not be removed because the audit log is unavailable.', 'audit_unavailable');
    return { lesson, resource };
  });
  const { lesson, resource } = removeResource.immediate();
  if (resource.resource_type === 'document') {
    await removeCourseMediaFile(lesson.id, resource.file_name, 'Lesson document cleanup failed after resource removal', {
      lessonId: lesson.lesson_id,
      resourceId: resource.id,
    });
  }
  res.status(204).end();
});

courseRouter.delete('/manage/lessons/:lessonId', requireStaff, async (req, res) => {
  const removeLesson = db.transaction(() => {
    const lesson = courseFromLesson(req.params.lessonId);
    if (!lesson) fail(404, 'Lesson not found.', 'not_found');
    requireEditableCourseManager(lesson.id, req.currentUser);
    const media = lesson.media_id ? db.prepare('SELECT file_name FROM media_files WHERE id = ?').get(lesson.media_id) : null;
    const documents = db.prepare("SELECT id, file_name FROM lesson_resources WHERE lesson_id = ? AND resource_type = 'document'").all(lesson.lesson_id);
    const captions = db.prepare('SELECT id, file_name FROM lesson_captions WHERE lesson_id = ?').all(lesson.lesson_id);
    db.prepare('DELETE FROM lessons WHERE id = ?').run(lesson.lesson_id);
    if (media) db.prepare('DELETE FROM media_files WHERE id = ?').run(lesson.media_id);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, lesson.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.lesson_deleted', entityType: 'lesson', entityId: lesson.lesson_id,
      summary: `Deleted lesson: ${lesson.lesson_title}`, details: { courseId: lesson.id } });
    if (!auditId) fail(500, 'Lesson could not be deleted because the audit log is unavailable.', 'audit_unavailable');
    return { lesson, media, documents, captions };
  });
  const { lesson, media, documents, captions } = removeLesson.immediate();
  if (media) await removeCourseMediaFile(lesson.id, media.file_name, 'Lesson video cleanup failed after lesson deletion', {
    lessonId: lesson.lesson_id,
    mediaId: lesson.media_id,
  });
  for (const item of documents) await removeCourseMediaFile(lesson.id, item.file_name, 'Lesson document cleanup failed after lesson deletion', {
    lessonId: lesson.lesson_id,
    resourceId: item.id,
  });
  for (const item of captions) await removeCourseMediaFile(lesson.id, item.file_name, 'Lesson caption cleanup failed after lesson deletion', {
    lessonId: lesson.lesson_id,
    captionId: item.id,
  });
  res.status(204).end();
});

courseRouter.post('/manage/modules/:moduleId/move', requireStaff, (req, res) => {
  const module = moduleCourse(req.params.moduleId);
  if (!module) fail(404, 'Module not found.', 'not_found');
  requireEditableCourseManager(module.id, req.currentUser);
  const direction = req.body?.direction;
  if (!['up', 'down'].includes(direction)) fail(400, 'Choose up or down.', 'validation_error');
  const move = db.transaction(() => {
    const currentModule = moduleCourse(req.params.moduleId);
    if (!currentModule) fail(404, 'Module not found.', 'not_found');
    requireEditableCourseManager(currentModule.id, req.currentUser);
    const modules = db.prepare('SELECT id, position FROM course_modules WHERE course_id = ? ORDER BY position, id').all(currentModule.id);
    const index = modules.findIndex((item) => item.id === currentModule.module_id);
    if (index < 0) return false;
    const current = modules[index];
    const other = modules[index + (direction === 'up' ? -1 : 1)];
    if (!other) return false;
    const temporaryPosition = modules.reduce((maximum, item) => Math.max(maximum, item.position), 0) + 1;
    db.prepare('UPDATE course_modules SET position = ? WHERE id = ?').run(temporaryPosition, current.id);
    db.prepare('UPDATE course_modules SET position = ? WHERE id = ?').run(current.position, other.id);
    db.prepare('UPDATE course_modules SET position = ? WHERE id = ?').run(other.position, current.id);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, currentModule.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.module_reordered', entityType: 'course', entityId: currentModule.id,
      summary: `Reordered modules in ${currentModule.title}`, details: { direction } });
    if (!auditId) fail(500, 'Modules could not be reordered because the audit log is unavailable.', 'audit_unavailable');
    return true;
  });
  move.immediate();
  res.json({ ok: true });
});

courseRouter.post('/manage/lessons/:lessonId/move', requireStaff, (req, res) => {
  const lesson = courseFromLesson(req.params.lessonId);
  if (!lesson) fail(404, 'Lesson not found.', 'not_found');
  requireEditableCourseManager(lesson.id, req.currentUser);
  const direction = req.body?.direction;
  if (!['up', 'down'].includes(direction)) fail(400, 'Choose up or down.', 'validation_error');
  const move = db.transaction(() => {
    const currentLesson = courseFromLesson(req.params.lessonId);
    if (!currentLesson) fail(404, 'Lesson not found.', 'not_found');
    requireEditableCourseManager(currentLesson.id, req.currentUser);
    const lessons = db.prepare('SELECT id, position FROM lessons WHERE module_id = ? ORDER BY position, id').all(currentLesson.module_id);
    const index = lessons.findIndex((item) => item.id === currentLesson.lesson_id);
    if (index < 0) return false;
    const current = lessons[index];
    const other = lessons[index + (direction === 'up' ? -1 : 1)];
    if (!other) return false;
    const temporaryPosition = lessons.reduce((maximum, item) => Math.max(maximum, item.position), 0) + 1;
    db.prepare('UPDATE lessons SET position = ? WHERE id = ?').run(temporaryPosition, current.id);
    db.prepare('UPDATE lessons SET position = ? WHERE id = ?').run(current.position, other.id);
    db.prepare('UPDATE lessons SET position = ? WHERE id = ?').run(other.position, current.id);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, currentLesson.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.lesson_reordered', entityType: 'lesson', entityId: currentLesson.lesson_id,
      summary: `Reordered lesson: ${currentLesson.lesson_title}`, details: { direction, courseId: currentLesson.id } });
    if (!auditId) fail(500, 'Lessons could not be reordered because the audit log is unavailable.', 'audit_unavailable');
    return true;
  });
  move.immediate();
  res.json({ ok: true });
});

courseRouter.put('/manage/courses/:courseId/final-exam', requireStaff, (req, res) => {
  const body = requireObjectBody(req.body, 'Final exam settings');
  const saveExam = db.transaction(() => {
    const course = requireEditableCourseManager(req.params.courseId, req.currentUser);
    const existing = db.prepare('SELECT * FROM quizzes WHERE course_id = ?').get(course.id);
    const title = textField(body.title ?? existing?.title ?? 'Final exam', 'Final exam title', 160, { required: true });
    const passMark = body.passMark === undefined ? existing?.pass_mark ?? 70 : intField(body.passMark, 'Pass mark', 1, 100);
    const questionsPerAttempt = body.questionsPerAttempt === undefined ? existing?.questions_per_attempt ?? 0 : body.questionsPerAttempt;
    if (!Number.isInteger(questionsPerAttempt) || questionsPerAttempt < 0) {
      fail(400, 'Questions per attempt must be zero (all questions) or a positive whole number.', 'validation_error');
    }
    const requiredForCompletion = body.requiredForCompletion === undefined
      ? Boolean(existing?.required_for_completion ?? true)
      : booleanField(body.requiredForCompletion, 'Required for course completion');
    const quizId = existing?.id ?? randomUUID();
    const stableId = existing?.stable_id || quizId;
    if (existing) {
      db.prepare(`UPDATE quizzes SET title = ?, pass_mark = ?, questions_per_attempt = ?, required_for_completion = ?,
        updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(title, passMark, questionsPerAttempt, requiredForCompletion ? 1 : 0, quizId);
    } else {
      db.prepare(`INSERT INTO quizzes
        (id, module_id, course_id, title, pass_mark, questions_per_attempt, required_for_completion, stable_id)
        VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`)
        .run(quizId, course.id, title, passMark, questionsPerAttempt, requiredForCompletion ? 1 : 0, stableId);
    }
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, course.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: existing ? 'course.final_exam_updated' : 'course.final_exam_created',
      entityType: 'quiz', entityId: quizId, summary: `${existing ? 'Updated' : 'Created'} final exam for ${course.title}`,
      details: { courseId: course.id, passMark, questionsPerAttempt, requiredForCompletion } });
    if (!auditId) fail(500, 'Final exam could not be saved because the audit log is unavailable.', 'audit_unavailable');
    return getCoursePayload(course, req.currentUser, { includeAnswers: true });
  });
  res.json({ course: saveExam.immediate() });
});

courseRouter.delete('/manage/courses/:courseId/final-exam', requireStaff, (req, res) => {
  const removeExam = db.transaction(() => {
    const course = requireEditableCourseManager(req.params.courseId, req.currentUser);
    const exam = db.prepare('SELECT id FROM quizzes WHERE course_id = ?').get(course.id);
    if (!exam) return false;
    db.prepare('DELETE FROM quizzes WHERE id = ?').run(exam.id);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, course.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.final_exam_deleted', entityType: 'quiz', entityId: exam.id,
      summary: `Removed final exam from ${course.title}`, details: { courseId: course.id } });
    if (!auditId) fail(500, 'Final exam could not be removed because the audit log is unavailable.', 'audit_unavailable');
    return true;
  });
  removeExam.immediate();
  res.status(204).end();
});

courseRouter.get('/manage/courses/:courseId/final-exam/questions', requireStaff, (req, res) => {
  const { course, exam } = finalExamForManager(req.params.courseId, req.currentUser);
  if (!exam) fail(404, 'Final exam not found.', 'not_found');
  const search = String(req.query.q ?? '').trim().slice(0, 120);
  const searchClause = search
    ? ` AND (instr(lower(prompt), lower(?)) > 0 OR EXISTS (
      SELECT 1 FROM quiz_choices searched_choice
      WHERE searched_choice.question_id = quiz_questions.id
        AND instr(lower(searched_choice.choice_text), lower(?)) > 0
    ))`
    : '';
  const searchParams = search ? [search, search] : [];
  const total = db.prepare(`SELECT COUNT(*) AS count FROM quiz_questions WHERE quiz_id = ?${searchClause}`)
    .get(exam.id, ...searchParams).count;
  const { page, pageSize, offset, hasMore } = paginationWindow(total, req.query.page, 20);
  const questionRows = db.prepare(`SELECT id, prompt, explanation, position FROM quiz_questions
    WHERE quiz_id = ?${searchClause} ORDER BY position, id LIMIT ? OFFSET ?`)
    .all(exam.id, ...searchParams, pageSize, offset).map((question) => ({
    id: question.id,
    prompt: question.prompt,
    explanation: question.explanation,
    position: question.position,
  }));
  // The page is bounded, so load all of its answer choices in one query instead of
  // adding a database round trip for every question in the bank.
  const questionIds = questionRows.map((question) => question.id);
  const choicesByQuestionId = new Map();
  if (questionRows.length > 0) {
    const placeholders = questionIds.map(() => '?').join(', ');
    for (const choice of db.prepare(`SELECT id, question_id, choice_text, is_correct FROM quiz_choices
      WHERE question_id IN (${placeholders}) ORDER BY question_id, position, id`).all(...questionIds)) {
      const choices = choicesByQuestionId.get(choice.question_id) ?? [];
      choices.push({ id: choice.id, text: choice.choice_text, isCorrect: Boolean(choice.is_correct) });
      choicesByQuestionId.set(choice.question_id, choices);
    }
  }
  const questions = questionRows.map((question) => ({ ...question, choices: choicesByQuestionId.get(question.id) ?? [] }));
  res.json({ courseId: course.id, questions, total, page, pageSize, hasMore });
});

courseRouter.post('/manage/courses/:courseId/final-exam/questions', requireStaff, (req, res) => {
  const question = normalizedQuizQuestion(req.body);
  const createQuestion = db.transaction(() => {
    const { course, exam } = finalExamForEditor(req.params.courseId, req.currentUser);
    if (!exam) fail(404, 'Final exam not found.', 'not_found');
    const id = randomUUID();
    const position = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM quiz_questions WHERE quiz_id = ?').get(exam.id).next;
    db.prepare('INSERT INTO quiz_questions (id, quiz_id, prompt, explanation, position) VALUES (?, ?, ?, ?, ?)')
      .run(id, exam.id, question.prompt, question.explanation, position);
    const insertChoice = db.prepare('INSERT INTO quiz_choices (id, question_id, choice_text, is_correct, position) VALUES (?, ?, ?, ?, ?)');
    question.choices.forEach((choice, index) => insertChoice.run(randomUUID(), id, choice.text, choice.isCorrect ? 1 : 0, index));
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, course.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.final_exam_question_created', entityType: 'quiz_question', entityId: id,
      summary: `Added a question to the final exam for ${course.title}`, details: { courseId: course.id, quizId: exam.id } });
    if (!auditId) fail(500, 'Question could not be saved because the audit log is unavailable.', 'audit_unavailable');
    return { id, prompt: question.prompt, explanation: question.explanation, position, choices: db.prepare(
      'SELECT id, choice_text, is_correct FROM quiz_choices WHERE question_id = ? ORDER BY position, id',
    ).all(id).map((choice) => ({ id: choice.id, text: choice.choice_text, isCorrect: Boolean(choice.is_correct) })) };
  });
  res.status(201).json({ question: createQuestion.immediate() });
});

courseRouter.post('/manage/courses/:courseId/final-exam/questions/import', requireStaff, (req, res) => {
  const rows = req.body?.questions;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 100) {
    fail(400, 'Import between one and 100 final exam questions at a time.', 'validation_error');
  }
  const questions = rows.map((question, index) => normalizedQuizQuestion(question, `Imported question ${index + 1}`));
  const importQuestions = db.transaction(() => {
    const { course, exam } = finalExamForEditor(req.params.courseId, req.currentUser);
    if (!exam) fail(404, 'Final exam not found.', 'not_found');
    let position = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM quiz_questions WHERE quiz_id = ?').get(exam.id).next;
    const insertQuestion = db.prepare('INSERT INTO quiz_questions (id, quiz_id, prompt, explanation, position) VALUES (?, ?, ?, ?, ?)');
    const insertChoice = db.prepare('INSERT INTO quiz_choices (id, question_id, choice_text, is_correct, position) VALUES (?, ?, ?, ?, ?)');
    for (const question of questions) {
      const questionId = randomUUID();
      insertQuestion.run(questionId, exam.id, question.prompt, question.explanation, position++);
      question.choices.forEach((choice, choiceIndex) => {
        insertChoice.run(randomUUID(), questionId, choice.text, choice.isCorrect ? 1 : 0, choiceIndex);
      });
    }
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, course.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.final_exam_questions_imported', entityType: 'quiz', entityId: exam.id,
      summary: `Imported ${questions.length} questions into the final exam for ${course.title}`,
      details: { courseId: course.id, quizId: exam.id, questionCount: questions.length } });
    if (!auditId) fail(500, 'Questions could not be imported because the audit log is unavailable.', 'audit_unavailable');
    return questions.length;
  });
  res.status(201).json({ importedCount: importQuestions.immediate() });
});

courseRouter.put('/manage/courses/:courseId/final-exam/questions/:questionId', requireStaff, (req, res) => {
  const question = normalizedQuizQuestion(req.body);
  const updateQuestion = db.transaction(() => {
    const { course, exam } = finalExamForEditor(req.params.courseId, req.currentUser);
    if (!exam) fail(404, 'Final exam not found.', 'not_found');
    const existing = db.prepare('SELECT id, position FROM quiz_questions WHERE id = ? AND quiz_id = ?').get(req.params.questionId, exam.id);
    if (!existing) fail(404, 'Final exam question not found.', 'not_found');
    db.prepare('UPDATE quiz_questions SET prompt = ?, explanation = ? WHERE id = ?').run(question.prompt, question.explanation, existing.id);
    db.prepare('DELETE FROM quiz_choices WHERE question_id = ?').run(existing.id);
    const insertChoice = db.prepare('INSERT INTO quiz_choices (id, question_id, choice_text, is_correct, position) VALUES (?, ?, ?, ?, ?)');
    question.choices.forEach((choice, index) => insertChoice.run(randomUUID(), existing.id, choice.text, choice.isCorrect ? 1 : 0, index));
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, course.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.final_exam_question_updated', entityType: 'quiz_question', entityId: existing.id,
      summary: `Updated a final exam question for ${course.title}`, details: { courseId: course.id, quizId: exam.id } });
    if (!auditId) fail(500, 'Question could not be saved because the audit log is unavailable.', 'audit_unavailable');
    return { id: existing.id, prompt: question.prompt, explanation: question.explanation, position: existing.position, choices: db.prepare(
      'SELECT id, choice_text, is_correct FROM quiz_choices WHERE question_id = ? ORDER BY position, id',
    ).all(existing.id).map((choice) => ({ id: choice.id, text: choice.choice_text, isCorrect: Boolean(choice.is_correct) })) };
  });
  res.json({ question: updateQuestion.immediate() });
});

courseRouter.delete('/manage/courses/:courseId/final-exam/questions/:questionId', requireStaff, (req, res) => {
  const deleteQuestion = db.transaction(() => {
    const { course, exam } = finalExamForEditor(req.params.courseId, req.currentUser);
    if (!exam) fail(404, 'Final exam not found.', 'not_found');
    const question = db.prepare('SELECT id FROM quiz_questions WHERE id = ? AND quiz_id = ?').get(req.params.questionId, exam.id);
    if (!question) fail(404, 'Final exam question not found.', 'not_found');
    db.prepare('DELETE FROM quiz_questions WHERE id = ?').run(question.id);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, course.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.final_exam_question_deleted', entityType: 'quiz_question', entityId: question.id,
      summary: `Removed a question from the final exam for ${course.title}`, details: { courseId: course.id, quizId: exam.id } });
    if (!auditId) fail(500, 'Question could not be removed because the audit log is unavailable.', 'audit_unavailable');
  });
  deleteQuestion.immediate();
  res.status(204).end();
});

courseRouter.put('/manage/modules/:moduleId/quiz', requireStaff, (req, res) => {
  const module = moduleCourse(req.params.moduleId);
  if (!module) fail(404, 'Module not found.', 'not_found');
  requireEditableCourseManager(module.id, req.currentUser);
  const title = textField(req.body?.title ?? 'Module quiz', 'Quiz title', 160, { required: true });
  const passMark = intField(req.body?.passMark ?? 70, 'Pass mark', 1, 100);
  const questions = req.body?.questions;
  if (!Array.isArray(questions)) fail(400, 'Questions must be an array.', 'validation_error');
  if (questions.length > 50) fail(400, 'A quiz can contain up to 50 questions.', 'validation_error');
  for (const question of questions) {
    if (!question || typeof question !== 'object' || Array.isArray(question)) {
      fail(400, 'Each quiz question must be an object.', 'validation_error');
    }
    if (!Array.isArray(question.choices)) fail(400, 'Each quiz question must include an answer-choice list.', 'validation_error');
    if (question.choices.length < 2 || question.choices.length > 6) {
      fail(400, 'Each quiz question must have between two and six answer choices.', 'validation_error');
    }
    let correctChoiceCount = 0;
    for (const choice of question.choices) {
      if (!choice || typeof choice !== 'object' || Array.isArray(choice)) {
        fail(400, 'Each answer choice must be an object.', 'validation_error');
      }
      if (choice.isCorrect !== undefined && typeof choice.isCorrect !== 'boolean') {
        fail(400, 'Correct-answer flags must be true or false.', 'validation_error');
      }
      if (choice.isCorrect === true) correctChoiceCount += 1;
    }
    if (correctChoiceCount !== 1) fail(400, 'Each quiz question must have exactly one correct answer.', 'validation_error');
  }
  const normalizedQuestions = questions.map((question) => ({
    prompt: textField(question.prompt, 'Question', 1000, { required: true }),
    explanation: textField(question.explanation, 'Explanation', 1000),
    choices: question.choices.map((choice) => ({
      text: textField(choice.text, 'Answer choice', 500, { required: true }),
      isCorrect: choice.isCorrect === true,
    })),
  }));
  // Keep response reads inside the transaction for both changed and unchanged quiz saves.
  function buildEditorCourse(courseId) {
    const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(courseId);
    return getCoursePayload(course, req.currentUser, { includeAnswers: true });
  }

  const saveQuiz = db.transaction(() => {
    const currentModule = moduleCourse(req.params.moduleId);
    if (!currentModule) fail(404, 'Module not found.', 'not_found');
    requireEditableCourseManager(currentModule.id, req.currentUser);
    const existingQuiz = db.prepare('SELECT id, title, pass_mark FROM quizzes WHERE module_id = ?').get(currentModule.module_id);
    if (existingQuiz) {
      const savedQuestions = db.prepare('SELECT id, prompt, explanation, position FROM quiz_questions WHERE quiz_id = ? ORDER BY position, id').all(existingQuiz.id);
      const savedChoices = db.prepare(`SELECT qc.question_id, qc.choice_text, qc.is_correct, qc.position
        FROM quiz_choices qc JOIN quiz_questions qq ON qq.id = qc.question_id
        WHERE qq.quiz_id = ? ORDER BY qq.position, qq.id, qc.position, qc.id`).all(existingQuiz.id);
      const choicesByQuestion = new Map();
      for (const choice of savedChoices) {
        const choices = choicesByQuestion.get(choice.question_id) ?? [];
        choices.push(choice);
        choicesByQuestion.set(choice.question_id, choices);
      }
      const unchanged = existingQuiz.title === title && existingQuiz.pass_mark === passMark
        && savedQuestions.length === normalizedQuestions.length
        && savedQuestions.every((question, qIndex) => {
          const requested = normalizedQuestions[qIndex];
          const choices = choicesByQuestion.get(question.id) ?? [];
          return question.position === qIndex && question.prompt === requested.prompt && question.explanation === requested.explanation
            && choices.length === requested.choices.length
            && choices.every((choice, cIndex) => choice.position === cIndex
              && choice.choice_text === requested.choices[cIndex].text
              && Boolean(choice.is_correct) === requested.choices[cIndex].isCorrect);
        });
      if (unchanged) return buildEditorCourse(currentModule.id);
    }
    const quizId = existingQuiz?.id || randomUUID();
    db.prepare(`INSERT INTO quizzes (id, module_id, title, pass_mark) VALUES (?, ?, ?, ?)
      ON CONFLICT(module_id) WHERE module_id IS NOT NULL
      DO UPDATE SET title = excluded.title, pass_mark = excluded.pass_mark, updated_at = CURRENT_TIMESTAMP`)
      .run(quizId, currentModule.module_id, title, passMark);
    db.prepare('DELETE FROM quiz_questions WHERE quiz_id = ?').run(quizId);
    // Prepare each child insert once, then reuse it for the bounded question and choice batches.
    const insertQuestion = db.prepare('INSERT INTO quiz_questions (id, quiz_id, prompt, explanation, position) VALUES (?, ?, ?, ?, ?)');
    const insertChoice = db.prepare('INSERT INTO quiz_choices (id, question_id, choice_text, is_correct, position) VALUES (?, ?, ?, ?, ?)');
    normalizedQuestions.forEach((question, qIndex) => {
      const questionId = randomUUID();
      insertQuestion.run(questionId, quizId, question.prompt, question.explanation, qIndex);
      question.choices.forEach((choice, cIndex) => {
        insertChoice.run(randomUUID(), questionId, choice.text, choice.isCorrect ? 1 : 0, cIndex);
      });
    });
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, currentModule.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.quiz_saved', entityType: 'quiz', entityId: quizId,
      summary: `Saved quiz for ${currentModule.title}`, details: { courseId: currentModule.id, passMark, questionCount: normalizedQuestions.length } });
    if (!auditId) fail(500, 'Quiz could not be saved because the audit log is unavailable.', 'audit_unavailable');
    return buildEditorCourse(currentModule.id);
  });
  const course = saveQuiz.immediate();
  res.json({ course });
});

courseRouter.delete('/manage/modules/:moduleId/quiz', requireStaff, (req, res) => {
  const deleteQuiz = db.transaction(() => {
    const module = moduleCourse(req.params.moduleId);
    if (!module) fail(404, 'Module not found.', 'not_found');
    requireEditableCourseManager(module.id, req.currentUser);
    db.prepare('DELETE FROM quizzes WHERE module_id = ?').run(module.module_id);
    db.prepare('UPDATE courses SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.currentUser.id, module.id);
    const auditId = writeAuditLog({ actor: req.currentUser, action: 'course.quiz_deleted', entityType: 'module', entityId: module.module_id,
      summary: `Removed quiz from ${module.title}`, details: { courseId: module.id } });
    if (!auditId) fail(500, 'Quiz could not be removed because the audit log is unavailable.', 'audit_unavailable');
    return module;
  });
  deleteQuiz.immediate();
  res.status(204).end();
});

courseRouter.get('/manage/courses/:courseId/access', requireStaff, (req, res) => {
  const managed = requireCourseManager(req.params.courseId, req.currentUser);
  const course = canonicalCourse(managed.logical_course_id || managed.id);
  if (!course) fail(404, 'Course not found.', 'not_found');
  const query = textField(req.query.q, 'Search', 100);
  const pageSize = 50;
  const requestedPage = pageQuery(req.query.page, MAX_COURSE_PAGE);
  const search = query ? textSearchPredicate(['u.username', 'u.email'], query) : null;
  const searchClause = search ? ` AND (${search.sql})` : '';
  const searchParams = search?.params || [];
  const total = db.prepare(`SELECT COUNT(*) AS count FROM users u
    WHERE u.role = 'learner'${searchClause}`)
    .get(...searchParams).count;
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / pageSize)));
  const offset = (page - 1) * pageSize;
  const assignedCount = db.prepare(`SELECT COUNT(*) AS count FROM course_grants g
    JOIN users u ON u.id = g.user_id
    WHERE g.course_id = ? AND u.role = 'learner'${searchClause}`)
    .get(course.id, ...searchParams).count;
  const assignedLimit = Math.min(pageSize, Math.max(0, assignedCount - offset));
  const users = assignedLimit ? db.prepare(`
    SELECT u.id, u.username, u.role, u.disabled, g.id AS grant_id, g.granted_at, gu.username AS granted_by
    FROM course_grants g CROSS JOIN users u ON u.id = g.user_id
    LEFT JOIN users gu ON gu.id = g.granted_by
    WHERE g.course_id = ? AND u.role = 'learner'${searchClause}
    ORDER BY u.username COLLATE NOCASE, u.id ASC LIMIT ? OFFSET ?
  `).all(course.id, ...searchParams, assignedLimit, offset) : [];
  const unassignedLimit = pageSize - users.length;
  if (unassignedLimit) users.push(...db.prepare(`
    SELECT u.id, u.username, u.role, u.disabled, NULL AS grant_id, NULL AS granted_at, NULL AS granted_by
    FROM users u
    WHERE u.role = 'learner' AND NOT EXISTS (
      SELECT 1 FROM course_grants g WHERE g.course_id = ? AND g.user_id = u.id
    )${searchClause}
    ORDER BY u.username COLLATE NOCASE, u.id ASC LIMIT ? OFFSET ?
  `).all(course.id, ...searchParams, unassignedLimit, Math.max(0, offset - assignedCount)));
  const accessUsers = users.map((user) => {
    const granted = Boolean(user.grant_id);
    const disabled = Boolean(user.disabled);
    const activeAndPublished = !disabled && course.status === 'published';
    const accessViaPath = activeAndPublished && course.visibility === 'private' && !granted
      && canLearnerAccess(course, { id: user.id, role: 'learner', disabled: false });
    const hasAccess = activeAndPublished && (course.visibility === 'public' || granted || accessViaPath);
    return {
      id: user.id,
      username: user.username,
      disabled,
      granted,
      hasAccess,
      accessViaPath,
      grantedAt: user.granted_at,
      grantedBy: user.granted_by,
    };
  });
  res.json({ users: accessUsers, total, page, pageSize });
});

courseRouter.put('/manage/courses/:courseId/access/:userId', requireStaff, (req, res) => {
  const grantAccess = db.transaction(() => {
    const managed = requireCourseManager(req.params.courseId, req.currentUser);
    const course = canonicalCourse(managed.logical_course_id || managed.id);
    if (!course) fail(404, 'Course not found.', 'not_found');
    const learner = db.prepare("SELECT id, username FROM users WHERE id = ? AND role = 'learner' AND disabled = 0").get(req.params.userId);
    if (!learner) fail(404, 'Active learner not found.', 'learner_not_found');
    const result = db.prepare('INSERT OR IGNORE INTO course_grants (id, course_id, user_id, granted_by) VALUES (?, ?, ?, ?)')
      .run(randomUUID(), course.id, learner.id, req.currentUser.id);
    enrollLearner(course.id, learner.id);
    if (result.changes) {
      const auditId = writeAuditLog({ actor: req.currentUser, action: course.visibility === 'private' ? 'course.access_granted' : 'course.learner_assigned',
        entityType: 'course', entityId: course.id, summary: `Assigned ${learner.username} to ${course.title}`,
        details: { learnerId: learner.id, learnerUsername: learner.username, visibility: course.visibility } });
      if (!auditId) fail(500, 'Learner access could not be granted because the audit log is unavailable.', 'audit_unavailable');
    }
    return { created: result.changes > 0, course, learner };
  });
  grantAccess.immediate();
  res.status(204).end();
});

courseRouter.delete('/manage/courses/:courseId/access/:userId', requireStaff, (req, res) => {
  const revokeAccess = db.transaction(() => {
    const managed = requireCourseManager(req.params.courseId, req.currentUser);
    const course = canonicalCourse(managed.logical_course_id || managed.id);
    if (!course) fail(404, 'Course not found.', 'not_found');
    const result = db.prepare('DELETE FROM course_grants WHERE course_id = ? AND user_id = ?').run(course.id, req.params.userId);
    if (result.changes) {
      const user = db.prepare('SELECT username FROM users WHERE id = ?').get(req.params.userId);
      const auditId = writeAuditLog({ actor: req.currentUser, action: course.visibility === 'private' ? 'course.access_revoked' : 'course.learner_unassigned',
        entityType: 'course', entityId: course.id, summary: `Unassigned ${user?.username || 'a learner'} from ${course.title}`,
        details: { learnerId: req.params.userId, learnerUsername: user?.username || null, visibility: course.visibility } });
      if (!auditId) fail(500, 'Learner access could not be revoked because the audit log is unavailable.', 'audit_unavailable');
    }
  });
  revokeAccess.immediate();
  res.status(204).end();
});

courseRouter.get('/lessons/:lessonId/feedback', (req, res) => {
  const lesson = requireFeedbackLesson(req.params.lessonId, req.currentUser);
  const isLearner = req.currentUser.role === 'learner';
  const summary = isLearner
    ? lessonReactionSummary(lesson.lesson_id, req.currentUser.id)
    : { reaction: null, counts: { like: 0, dislike: 0 } };
  const requestedPage = pageQuery(req.query.page);
  const pageSize = 20;
  const anchorId = req.query.anchorId;
  if (anchorId !== undefined && (typeof anchorId !== 'string' || !anchorId || anchorId.length > 120)) {
    fail(400, 'Choose a valid comment page anchor.', 'validation_error');
  }
  let paginationStable = true;
  // A matching total can hide inserts and removals that move an offset page.
  if (anchorId !== undefined && requestedPage > 1) {
    const expectedAnchor = db.prepare(`SELECT id FROM lesson_comments WHERE lesson_id = ?
      ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET ?`)
      .get(lesson.lesson_id, (requestedPage - 1) * pageSize - 1)?.id;
    paginationStable = expectedAnchor === anchorId;
  }
  const selectComments = db.prepare(`SELECT c.id, c.body, c.created_at, u.username, COUNT(*) OVER () AS total
    FROM lesson_comments c JOIN users u ON u.id = c.user_id
    WHERE c.lesson_id = ? ORDER BY c.created_at DESC, c.id DESC LIMIT ? OFFSET ?`);
  let comments = selectComments.all(lesson.lesson_id, pageSize, (requestedPage - 1) * pageSize);
  let total = comments[0]?.total ?? 0;
  let page = requestedPage;
  if (!comments.length && requestedPage > 1) {
    total = db.prepare('SELECT COUNT(*) AS count FROM lesson_comments WHERE lesson_id = ?').get(lesson.lesson_id).count;
    page = Math.min(requestedPage, Math.max(1, Math.ceil(total / pageSize)));
    if (page < requestedPage) comments = selectComments.all(lesson.lesson_id, pageSize, (page - 1) * pageSize);
  }
  res.json({
    lessonId: lesson.lesson_id,
    reaction: summary.reaction,
    counts: summary.counts,
    comments: comments.map((comment) => ({ id: comment.id, body: comment.body, username: comment.username, createdAt: comment.created_at })),
    total,
    page,
    pageSize,
    paginationStable,
  });
});

courseRouter.put('/lessons/:lessonId/reaction', learnerReactionLimiter, (req, res) => {
  const saveReaction = db.transaction(() => {
    const lesson = requireLearnerLesson(req.params.lessonId, req.currentUser);
    const reaction = req.body?.reaction;
    if (reaction !== null && reaction !== 'like' && reaction !== 'dislike') {
      fail(400, 'Choose like, dislike, or clear your reaction.', 'invalid_reaction');
    }
    if (reaction === null) {
      db.prepare('DELETE FROM lesson_reactions WHERE lesson_id = ? AND user_id = ?').run(lesson.lesson_id, req.currentUser.id);
    } else {
      db.prepare(`INSERT INTO lesson_reactions (lesson_id, user_id, reaction) VALUES (?, ?, ?)
        ON CONFLICT(lesson_id, user_id) DO UPDATE SET reaction = excluded.reaction, updated_at = CURRENT_TIMESTAMP`)
        .run(lesson.lesson_id, req.currentUser.id, reaction);
    }
    const summary = lessonReactionSummary(lesson.lesson_id, req.currentUser.id);
    return { reaction, counts: summary.counts };
  });
  res.json(saveReaction.immediate());
});

courseRouter.post('/lessons/:lessonId/comments', learnerCommentLimiter, (req, res) => {
  if (typeof req.body?.body !== 'string') fail(400, 'Enter a comment before posting.', 'invalid_comment');
  const body = req.body.body.trim();
  if (!body || body.length > 2000) fail(400, 'Comments must be between 1 and 2,000 characters.', 'invalid_comment');
  const createComment = db.transaction(() => {
    const lesson = requireLearnerLesson(req.params.lessonId, req.currentUser);
    const id = randomUUID();
    db.prepare('INSERT INTO lesson_comments (id, lesson_id, user_id, body) VALUES (?, ?, ?, ?)')
      .run(id, lesson.lesson_id, req.currentUser.id, body);
    const comment = db.prepare(`SELECT c.id, c.body, c.created_at, u.username,
      (SELECT COUNT(*) FROM lesson_comments WHERE lesson_id = c.lesson_id) AS total
      FROM lesson_comments c JOIN users u ON u.id = c.user_id WHERE c.id = ?`).get(id);
    return { comment: { id: comment.id, body: comment.body, username: comment.username, createdAt: comment.created_at }, total: comment.total };
  });
  res.status(201).json(createComment.immediate());
});

courseRouter.delete('/lessons/:lessonId/comments/:commentId', (req, res) => {
  const removeComment = db.transaction(() => {
    const lesson = courseFromLesson(req.params.lessonId);
    if (!lesson) fail(404, 'Lesson not found.', 'not_found');
    requireCourseManager(lesson.id, req.currentUser);
    if (lesson.status !== 'published') fail(404, 'Lesson not found.', 'not_found');
    const comment = db.prepare(`SELECT c.id, c.user_id, u.username FROM lesson_comments c
      JOIN users u ON u.id = c.user_id WHERE c.id = ? AND c.lesson_id = ?`)
      .get(req.params.commentId, lesson.lesson_id);
    if (!comment) fail(404, 'Comment not found.', 'not_found');
    db.prepare('DELETE FROM lesson_comments WHERE id = ? AND lesson_id = ?').run(comment.id, lesson.lesson_id);
    const auditId = writeAuditLog({
      actor: req.currentUser,
      action: 'course.comment_removed',
      entityType: 'lesson_comment',
      entityId: comment.id,
      summary: `Removed a learner comment from "${lesson.lesson_title}"`,
      details: {
        courseId: lesson.id,
        courseTitle: lesson.title,
        lessonId: lesson.lesson_id,
        lessonTitle: lesson.lesson_title,
        commentAuthorId: comment.user_id,
        commentAuthorUsername: comment.username,
      },
    });
    if (!auditId) fail(500, 'The comment could not be removed because the audit log is unavailable.', 'audit_unavailable');
    return { lesson };
  });
  removeComment.immediate();
  res.status(204).end();
});

courseRouter.put('/lessons/:lessonId/completion', (req, res) => {
  const completeLesson = db.transaction(() => {
    const lesson = courseFromLesson(req.params.lessonId);
    if (!lesson) fail(404, 'Lesson not found.', 'not_found');
    requireCourseViewer(lesson.id, req.currentUser);
    if (lesson.status !== 'published' || !lesson.media_id) fail(404, 'Lesson video is not available.', 'not_found');
    const alreadyCompleted = Boolean(db.prepare('SELECT 1 FROM lesson_progress WHERE user_id = ? AND lesson_id = ?')
      .get(req.currentUser.id, lesson.lesson_id));
    if (req.currentUser.role === 'learner' && !isLessonUnlocked(lesson.lesson_id, req.currentUser)) {
      fail(423, 'Complete the previous lesson before opening this one.', 'lesson_locked');
    }
    if (!alreadyCompleted && !lessonVideoWasWatched(req.currentUser.id, lesson.lesson_id)) {
      fail(409, 'Watch the full lesson video before marking it complete.', 'video_watch_required');
    }
    enrollLearner(lesson.id, req.currentUser.id);
    db.prepare('INSERT OR IGNORE INTO lesson_progress (user_id, lesson_id) VALUES (?, ?)').run(req.currentUser.id, lesson.lesson_id);
    syncLearnerPathsForCourse(lesson.id, req.currentUser.id);
    return issueCertificateIfComplete(lesson.id, req.currentUser);
  });
  let certificate;
  try {
    certificate = completeLesson.immediate();
  } catch (error) {
    if (error?.code === 'video_watch_required') {
      const lesson = courseFromLesson(req.params.lessonId);
      if (lesson) {
        const watchProgress = getLessonWatchProgress(req.currentUser, lesson.lesson_id);
        const watchedSeconds = db.prepare(`SELECT watched_seconds FROM lesson_watch_telemetry
          WHERE user_id = ? AND lesson_id = ?`).get(req.currentUser.id, lesson.lesson_id)?.watched_seconds ?? 0;
        writeSystemLog('warn', 'lesson-watch', 'Rejected lesson completion before verified video watch', {
          userId: req.currentUser.id,
          username: req.currentUser.username,
          role: req.currentUser.role,
          courseId: lesson.id,
          lessonId: lesson.lesson_id,
          watchedSeconds,
          watchedUntilSeconds: watchProgress.watchedUntilSeconds,
          durationSeconds: watchProgress.durationSeconds,
        });
      }
    }
    throw error;
  }
  res.json({ completed: true, certificate });
});

courseRouter.delete('/lessons/:lessonId/completion', (req, res) => {
  const lesson = courseFromLesson(req.params.lessonId);
  if (!lesson) fail(404, 'Lesson not found.', 'not_found');
  requireCourseViewer(lesson.id, req.currentUser);
  db.prepare('DELETE FROM lesson_progress WHERE user_id = ? AND lesson_id = ?').run(req.currentUser.id, lesson.lesson_id);
  res.json({ completed: false });
});

function parseQuizAttemptSnapshot(attempt) {
  let snapshot;
  try {
    snapshot = JSON.parse(attempt.question_snapshot_json);
    if (!Array.isArray(snapshot) || snapshot.some((question) => !question || typeof question !== 'object' || Array.isArray(question))) {
      throw new TypeError('Invalid question snapshot shape.');
    }
  } catch (error) {
    // Keep a corrupt breakdown from obscuring the score returned by the course payload.
    writeSystemLog('error', 'quiz-attempt', 'Saved quiz question breakdown data is invalid.', {
      attemptId: attempt.id,
      quizId: attempt.quiz_id,
      errorName: String(error?.name || 'Error').slice(0, 100),
    });
    fail(500, 'The saved question breakdown is unavailable.', 'quiz_attempt_details_unavailable');
  }
  return snapshot;
}

function summarizeQuizAttempt(attempt, snapshot) {
  const questions = Array.isArray(snapshot) ? snapshot : [];
  return {
    id: attempt.id,
    score: attempt.score,
    correctCount: questions.reduce((count, question) => count + Number(Boolean(
      question.correctChoiceId && question.selectedChoiceId === question.correctChoiceId,
    )), 0),
    questionCount: questions.length,
    passed: Boolean(attempt.passed),
    ...(attempt.submitted_at ? { submittedAt: attempt.submitted_at } : {}),
  };
}

function finalExamAttemptQuestions(snapshot) {
  return snapshot.map(({ correctChoiceId, explanation, ...question }) => question);
}

function isValidFinalExamAttemptSnapshot(snapshot) {
  if (!Array.isArray(snapshot) || snapshot.length === 0) return false;
  const questionIds = new Set();
  return snapshot.every((question) => {
    if (!question || typeof question !== 'object' || Array.isArray(question)
      || typeof question.id !== 'string' || !question.id || questionIds.has(question.id)
      || typeof question.prompt !== 'string' || !Array.isArray(question.choices) || question.choices.length < 2
      || typeof question.correctChoiceId !== 'string') return false;
    questionIds.add(question.id);
    const choiceIds = new Set();
    for (const choice of question.choices) {
      if (!choice || typeof choice !== 'object' || Array.isArray(choice)
        || typeof choice.id !== 'string' || !choice.id || choiceIds.has(choice.id)
        || typeof choice.text !== 'string') return false;
      choiceIds.add(choice.id);
    }
    return choiceIds.has(question.correctChoiceId);
  });
}

courseRouter.post('/quizzes/:quizId/attempts/start', quizAttemptLimiter, (req, res) => {
  const startAttempt = db.transaction(() => {
    const quiz = quizCourse(req.params.quizId);
    if (!quiz || !quiz.quiz_course_id) fail(404, 'Final exam not found.', 'not_found');
    requireCourseViewer(quiz.id, req.currentUser);
    if (quiz.status !== 'published') fail(404, 'Final exam is not available.', 'not_found');
    const active = db.prepare(`SELECT id, question_snapshot_json FROM quiz_attempt_sessions
      WHERE quiz_id = ? AND user_id = ? AND completed_at IS NULL`).get(quiz.quiz_id, req.currentUser.id);
    if (active) {
      try {
        const snapshot = JSON.parse(active.question_snapshot_json);
        if (!isValidFinalExamAttemptSnapshot(snapshot)) throw new TypeError('Invalid exam attempt snapshot.');
        return { attemptSessionId: active.id, questions: finalExamAttemptQuestions(snapshot) };
      } catch (error) {
        writeSystemLog('error', 'quiz-attempt', 'Saved final exam attempt session data is invalid.', {
          attemptId: active.id,
          quizId: quiz.quiz_id,
          errorName: String(error?.name || 'Error').slice(0, 100),
        });
        db.prepare(`UPDATE quiz_attempt_sessions SET completed_at = CURRENT_TIMESTAMP
          WHERE id = ? AND completed_at IS NULL`).run(active.id);
      }
    }
    if (req.body?.resumeOnly === true) return null;
    const questionRows = db.prepare('SELECT id, prompt, explanation FROM quiz_questions WHERE quiz_id = ? ORDER BY position, id').all(quiz.quiz_id);
    if (!questionRows.length) fail(400, 'This final exam has no questions yet.', 'quiz_empty');
    const selectionCount = quiz.questions_per_attempt || questionRows.length;
    if (selectionCount > questionRows.length) fail(409, 'The final exam question bank is smaller than the configured attempt size.', 'quiz_incomplete');
    const selectedQuestions = selectRandomQuizQuestions(questionRows, selectionCount);
    const questionIds = selectedQuestions.map((question) => question.id);
    const choicesByQuestion = new Map();
    for (let offset = 0; offset < questionIds.length; offset += 500) {
      const questionBatch = questionIds.slice(offset, offset + 500);
      const placeholders = questionBatch.map(() => '?').join(', ');
      for (const choice of db.prepare(`SELECT id, question_id, choice_text, is_correct FROM quiz_choices
        WHERE question_id IN (${placeholders}) ORDER BY question_id, position, id`).all(...questionBatch)) {
        const choices = choicesByQuestion.get(choice.question_id) ?? [];
        choices.push({ id: choice.id, text: choice.choice_text, isCorrect: Boolean(choice.is_correct) });
        choicesByQuestion.set(choice.question_id, choices);
      }
    }
    const snapshot = selectedQuestions.map((question) => {
      const choices = choicesByQuestion.get(question.id) ?? [];
      const correctChoiceId = choices.find((choice) => choice.isCorrect)?.id;
      if (choices.length < 2 || !correctChoiceId || choices.filter((choice) => choice.isCorrect).length !== 1) {
        fail(409, 'The final exam contains an incomplete question.', 'quiz_incomplete');
      }
      return {
        id: question.id,
        prompt: question.prompt,
        explanation: question.explanation,
        correctChoiceId,
        choices: choices.map(({ isCorrect, ...choice }) => choice),
      };
    });
    const attemptSessionId = randomUUID();
    db.prepare(`INSERT INTO quiz_attempt_sessions (id, quiz_id, user_id, question_snapshot_json)
      VALUES (?, ?, ?, ?)`).run(attemptSessionId, quiz.quiz_id, req.currentUser.id, JSON.stringify(snapshot));
    return { attemptSessionId, questions: finalExamAttemptQuestions(snapshot) };
  });
  const attempt = startAttempt.immediate();
  res.status(attempt ? 201 : 200).json(attempt ?? { attemptSessionId: null, questions: [] });
});

courseRouter.post('/quizzes/:quizId/attempts', quizAttemptLimiter, (req, res) => {
  const submitAttempt = db.transaction(() => {
    const quiz = quizCourse(req.params.quizId);
    if (!quiz) fail(404, 'Quiz not found.', 'not_found');
    requireCourseViewer(quiz.id, req.currentUser);
    if (quiz.status !== 'published') fail(404, 'Quiz is not available.', 'not_found');
    if (quiz.quiz_course_id) {
      const sessionId = req.body?.attemptSessionId;
      if (typeof sessionId !== 'string' || !sessionId) fail(400, 'Start a final exam attempt before submitting answers.', 'attempt_required');
      const session = db.prepare(`SELECT * FROM quiz_attempt_sessions
        WHERE id = ? AND quiz_id = ? AND user_id = ? AND completed_at IS NULL`)
        .get(sessionId, quiz.quiz_id, req.currentUser.id);
      if (!session) fail(409, 'This final exam attempt is no longer active. Start a new attempt.', 'attempt_expired');
      let sessionSnapshot;
      try {
        sessionSnapshot = JSON.parse(session.question_snapshot_json);
        if (!isValidFinalExamAttemptSnapshot(sessionSnapshot)) throw new TypeError('Invalid exam attempt snapshot.');
      } catch {
        fail(500, 'The saved final exam attempt is unavailable.', 'attempt_unavailable');
      }
      const answers = req.body?.answers;
      if (!answers || typeof answers !== 'object' || Array.isArray(answers)) fail(400, 'Choose an answer for every question.', 'answers_required');
      const questionIds = sessionSnapshot.map((question) => question.id);
      const answerIds = Object.keys(answers);
      const questionIdSet = new Set(questionIds);
      if (answerIds.some((id) => !questionIdSet.has(id))) fail(400, 'One of the selected answers is invalid.', 'invalid_answer');
      if (answerIds.length !== questionIds.length) fail(400, 'Choose an answer for every question.', 'answers_required');
      let correct = 0;
      const snapshot = sessionSnapshot.map((question) => {
        const selectedChoiceId = answers[question.id];
        if (!question.choices.some((choice) => choice.id === selectedChoiceId)) fail(400, 'One of the selected answers is invalid.', 'invalid_answer');
        if (question.correctChoiceId === selectedChoiceId) correct += 1;
        return { ...question, selectedChoiceId };
      });
      const score = Math.round((correct / snapshot.length) * 100);
      const passed = score >= quiz.pass_mark;
      const attemptId = randomUUID();
      enrollLearner(quiz.id, req.currentUser.id);
      db.prepare(`INSERT INTO quiz_attempts (id, quiz_id, user_id, score, passed, answers_json, question_snapshot_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(attemptId, quiz.quiz_id, req.currentUser.id, score, passed ? 1 : 0, JSON.stringify(answers), JSON.stringify(snapshot));
      db.prepare('UPDATE quiz_attempt_sessions SET completed_at = CURRENT_TIMESTAMP WHERE id = ?').run(session.id);
      if (passed && quiz.required_for_completion) {
        syncLearnerPathsForCourse(quiz.id, req.currentUser.id);
      }
      const certificate = passed && quiz.required_for_completion ? issueCertificateIfComplete(quiz.id, req.currentUser) : null;
      const attempt = summarizeQuizAttempt({
        id: attemptId,
        score,
        passed,
        submitted_at: db.prepare('SELECT submitted_at FROM quiz_attempts WHERE id = ?').get(attemptId).submitted_at,
      }, snapshot);
      return { attempt, certificate };
    }
    const questions = db.prepare('SELECT * FROM quiz_questions WHERE quiz_id = ? ORDER BY position, id').all(quiz.quiz_id);
    if (!questions.length) fail(400, 'This quiz has no questions yet.', 'quiz_empty');
    const answers = req.body?.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) fail(400, 'Choose an answer for every question.', 'answers_required');
    const answerIds = Object.keys(answers);
    const questionIds = questions.map((question) => question.id);
    const questionIdSet = new Set(questionIds);
    // Reject unknown question keys separately from genuinely missing answers.
    if (answerIds.some((id) => !questionIdSet.has(id))) fail(400, 'One of the selected answers is invalid.', 'invalid_answer');
    if (answerIds.length !== questions.length) fail(400, 'Choose an answer for every question.', 'answers_required');
    const placeholders = questionIds.map(() => '?').join(', ');
    const choicesByQuestion = new Map();
    for (const choice of db.prepare(`
      SELECT id, question_id, choice_text, is_correct FROM quiz_choices
      WHERE question_id IN (${placeholders}) ORDER BY question_id, position, id
    `).all(...questionIds)) {
      const choices = choicesByQuestion.get(choice.question_id) ?? [];
      choices.push(choice);
      choicesByQuestion.set(choice.question_id, choices);
    }
    let correct = 0;
    const snapshot = [];
    for (const question of questions) {
      const choices = choicesByQuestion.get(question.id) ?? [];
      if (choices.length < 2 || choices.filter((choice) => choice.is_correct).length !== 1) {
        fail(409, 'The quiz contains an incomplete question.', 'quiz_incomplete');
      }
      const answerId = answers[question.id];
      const selected = choices.find((choice) => choice.id === answerId);
      if (!selected) fail(400, 'One of the selected answers is invalid.', 'invalid_answer');
      if (selected.is_correct) correct += 1;
      snapshot.push({
        id: question.id,
        prompt: question.prompt,
        explanation: question.explanation,
        correctChoiceId: choices.find((choice) => choice.is_correct)?.id,
        choices: choices.map((choice) => ({ id: choice.id, text: choice.choice_text })),
        selectedChoiceId: selected.id,
      });
    }
    const score = Math.round((correct / questions.length) * 100);
    const passMark = db.prepare('SELECT pass_mark FROM quizzes WHERE id = ?').get(quiz.quiz_id).pass_mark;
    const passed = score >= passMark;
    const attemptId = randomUUID();
    enrollLearner(quiz.id, req.currentUser.id);
    db.prepare(`INSERT INTO quiz_attempts (id, quiz_id, user_id, score, passed, answers_json, question_snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(attemptId, quiz.quiz_id, req.currentUser.id, score, passed ? 1 : 0, JSON.stringify(answers), JSON.stringify(snapshot));
    if (passed) syncLearnerPathsForCourse(quiz.id, req.currentUser.id);
    const certificate = issueCertificateIfComplete(quiz.id, req.currentUser);
    const attempt = summarizeQuizAttempt({
      id: attemptId,
      score,
      passed,
      submitted_at: db.prepare('SELECT submitted_at FROM quiz_attempts WHERE id = ?').get(attemptId).submitted_at,
    }, snapshot);
    return { attempt, certificate };
  });
  res.status(201).json(submitAttempt.immediate());
});

courseRouter.get('/quizzes/:quizId/attempts/:attemptId', (req, res) => {
  const quiz = quizCourse(req.params.quizId);
  if (!quiz) fail(404, 'Quiz not found.', 'not_found');
  requireCourseViewer(quiz.id, req.currentUser);
  const attempt = db.prepare('SELECT * FROM quiz_attempts WHERE id = ? AND quiz_id = ? AND user_id = ?')
    .get(req.params.attemptId, req.params.quizId, req.currentUser.id);
  if (!attempt) fail(404, 'Quiz result not found.', 'not_found');
  res.json({ attempt: summarizeQuizAttempt(attempt, parseQuizAttemptSnapshot(attempt)) });
});

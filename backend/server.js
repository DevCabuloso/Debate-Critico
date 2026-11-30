const express = require('express');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { createClient } = require('@supabase/supabase-js');
const createRegistrationRouter = require('./routes/registration');
const createAdminContentRouter = require('./routes/admin-content');
const createAdminProfilesRouter = require('./routes/admin-profiles');
const { modules: minicourseModules } = require('./minicourse');
const { calculateUniqueWatchedSeconds, hasVideoEnded } = require('./video-progress');

const app = express();
const PORT = process.env.PORT || 3001;
const supabaseUrl = process.env.SUPABASE_URL;
const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

if (!supabaseUrl || !supabasePublishableKey || !supabaseSecretKey) {
  throw new Error('Configure SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY e SUPABASE_SECRET_KEY no arquivo .env.');
}

const supabase = createClient(supabaseUrl, supabaseSecretKey, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
    detectSessionInUrl: false,
  },
});
const supabaseAuth = createClient(supabaseUrl, supabasePublishableKey, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
    detectSessionInUrl: false,
  },
});

app.use(express.json({ limit: '2mb' }));
const frontendBuildPath = path.resolve(__dirname, '../frontend/dist');
app.use(express.static(frontendBuildPath));

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function handleDatabaseError(res, error) {
  console.error('Supabase request failed:', error.message, error.code || '', error.details || '', error.hint || '');
  return res.status(500).json({
    code: 'DATABASE_ERROR',
    message: 'Não foi possível concluir a operação no banco de dados.',
  });
}

function toVideo(video) {
  return {
    id: video.id,
    title: video.title,
    description: video.description,
    mediaType: video.media_type || 'VIDEO',
    contentText: video.content_text || null,
    youtubeUrl: video.youtube_url,
    youtubeId: video.youtube_id,
    duration: video.duration_seconds,
    language: video.language,
    status: video.status,
    embeddable: video.embeddable,
    difficultyLevel: video.difficulty_level,
    equivalenceGroup: video.equivalence_group || null,
    categories: (video.video_category_relations || [])
      .map((relation) => relation.video_categories?.name)
      .filter(Boolean),
  };
}

function ensureAuth(req, res, next) {
  Promise.resolve().then(async () => {
    const authorization = req.headers.authorization || '';
    const accessToken = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!accessToken) {
      return res.status(401).json({ code: 'UNAUTHORIZED', message: 'Envie um access token Bearer válido.' });
    }

    const { data: authData, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !authData.user) {
      return res.status(401).json({ code: 'INVALID_TOKEN', message: 'Sessão inválida ou expirada.' });
    }

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('id, name, email, role, status')
      .eq('id', authData.user.id)
      .maybeSingle();

    if (profileError) {
      return handleDatabaseError(res, profileError);
    }
    if (!profile || profile.status !== 'ACTIVE') {
      return res.status(403).json({ code: 'PROFILE_INACTIVE', message: 'Perfil não encontrado ou inativo.' });
    }

    req.user = profile;
    next();
  }).catch(next);
}

function ensureAdmin(req, res, next) {
  if (req.user?.role !== 'ADMIN') {
    return res.status(403).json({ code: 'FORBIDDEN', message: 'Acesso administrativo negado.' });
  }
  next();
}

app.use('/api/v1/auth', createRegistrationRouter({
  supabase,
  supabaseAuth,
  asyncRoute,
  handleDatabaseError,
  ensureAuth,
}));

function shuffle(items) {
  const shuffled = [...items];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

function normalizeManualQuizQuestions(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) {
    return { error: 'Inclua entre 1 e 50 questões.' };
  }

  const questions = [];
  for (const [index, question] of input.entries()) {
    const number = index + 1;
    if (!question || typeof question !== 'object' || Array.isArray(question)) {
      return { error: `A questão ${number} é inválida.` };
    }

    const statement = typeof question.statement === 'string' ? question.statement.trim() : '';
    const explanation = typeof question.explanation === 'string' ? question.explanation.trim() : '';
    const category = typeof question.category === 'string' ? question.category.trim() : '';
    const difficulty = question.difficulty;
    const evidenceExcerpt = typeof question.evidenceExcerpt === 'string' ? question.evidenceExcerpt.trim() : '';
    if (!statement || statement.length > 1000 || !explanation || explanation.length > 2000
      || !category || category.length > 100 || !evidenceExcerpt || evidenceExcerpt.length > 2000) {
      return { error: `Preencha enunciado, explicação, categoria e evidência da questão ${number} dentro dos limites indicados.` };
    }
    if (!['EASY', 'MEDIUM', 'HARD'].includes(difficulty)) {
      return { error: `Selecione a dificuldade da questão ${number}.` };
    }

    if (!Array.isArray(question.options) || question.options.length < 2 || question.options.length > 6) {
      return { error: `A questão ${number} deve ter entre 2 e 6 alternativas.` };
    }
    const options = question.options.map((option) => (typeof option === 'string' ? option.trim() : ''));
    if (options.some((option) => !option || option.length > 500)
      || new Set(options.map((option) => option.toLocaleLowerCase('pt-BR'))).size !== options.length) {
      return { error: `Preencha alternativas distintas e com até 500 caracteres na questão ${number}.` };
    }
    if (!Number.isInteger(question.correctOption) || question.correctOption < 0 || question.correctOption >= options.length) {
      return { error: `Marque a alternativa correta da questão ${number}.` };
    }

    let timestampSeconds = null;
    if (question.timestampSeconds !== undefined && question.timestampSeconds !== null && question.timestampSeconds !== '') {
      if (!Number.isInteger(question.timestampSeconds) || question.timestampSeconds < 0 || question.timestampSeconds > 2147483647) {
        return { error: `O timestamp da questão ${number} deve ser um número inteiro positivo.` };
      }
      timestampSeconds = question.timestampSeconds;
    }

    questions.push({
      statement,
      explanation,
      category,
      difficulty,
      evidenceExcerpt,
      timestampSeconds,
      options,
      correctOption: question.correctOption,
    });
  }

  return { questions };
}

async function getCycle(cycleId, userId) {
  const result = await supabase
    .from('user_cycles')
    .select('*')
    .eq('id', cycleId)
    .eq('user_id', userId)
    .maybeSingle();
  if (result.error || !result.data || result.data.status !== 'ACTIVE'
    || !['LEARNING', 'FINAL_QUIZ'].includes(result.data.state)) return result;

  const { data: completion, error: completionError } = await supabase
    .from('user_minicourse_completions')
    .select('user_id')
    .eq('user_id', userId)
    .maybeSingle();
  if (completionError) return { data: null, error: completionError };

  let requiredState = result.data.state;
  if (result.data.state === 'LEARNING' && completion) requiredState = 'FINAL_VIDEO';
  if (result.data.state === 'FINAL_QUIZ' && !completion) requiredState = 'LEARNING';
  if (requiredState === result.data.state) return result;

  const updated = await supabase
    .from('user_cycles')
    .update({ state: requiredState, state_updated_at: new Date().toISOString() })
    .eq('id', cycleId)
    .eq('user_id', userId)
    .eq('status', 'ACTIVE')
    .eq('state', result.data.state)
    .select('*')
    .maybeSingle();
  if (updated.error || updated.data) return updated;
  return supabase
    .from('user_cycles')
    .select('*')
    .eq('id', cycleId)
    .eq('user_id', userId)
    .maybeSingle();
}

function toCycle(cycle) {
  return {
    id: cycle.id,
    userId: cycle.user_id,
    videoId: cycle.video_id,
    quizId: cycle.quiz_id,
    cycleNumber: cycle.cycle_number,
    state: cycle.state,
    status: cycle.status,
    startedAt: cycle.started_at,
    completedAt: cycle.completed_at,
  };
}

async function loadMinicourseProgress(userId) {
  const [lessonsResult, modulesResult, completionResult, initialAttemptResult] = await Promise.all([
    supabase.from('user_minicourse_lessons').select('lesson_id').eq('user_id', userId),
    supabase.from('user_minicourse_modules')
      .select('module_id, best_score, last_score, last_correct, question_count, attempts, passed_at')
      .eq('user_id', userId),
    supabase.from('user_minicourse_completions')
      .select('completed_at')
      .eq('user_id', userId)
      .maybeSingle(),
    supabase.from('quiz_attempts')
      .select('id, user_cycles!inner(user_id)')
      .eq('user_cycles.user_id', userId)
      .eq('attempt_type', 'INITIAL')
      .eq('status', 'SUBMITTED')
      .limit(1)
      .maybeSingle(),
  ]);
  const error = lessonsResult.error || modulesResult.error || completionResult.error || initialAttemptResult.error;
  if (error) return { error };

  const moduleRows = new Map(modulesResult.data.map((item) => [item.module_id, item]));
  return {
    progress: {
      lessons: lessonsResult.data.map((item) => item.lesson_id),
      passed: modulesResult.data.filter((item) => item.passed_at).map((item) => item.module_id),
      attempts: Object.fromEntries(modulesResult.data.map((item) => [item.module_id, {
        best: item.best_score,
        last: item.last_score,
        total: item.question_count,
        correct: item.last_correct,
        count: item.attempts,
      }])),
      courseCompleted: Boolean(completionResult.data?.completed_at),
      completedAt: completionResult.data?.completed_at || null,
      available: Boolean(initialAttemptResult.data) || Boolean(completionResult.data?.completed_at),
    },
  };
}

async function completeMinicourseIfEligible(userId) {
  const [lessonsResult, modulesResult] = await Promise.all([
    supabase.from('user_minicourse_lessons').select('lesson_id').eq('user_id', userId),
    supabase.from('user_minicourse_modules').select('module_id, passed_at').eq('user_id', userId),
  ]);
  const error = lessonsResult.error || modulesResult.error;
  if (error) return { error };

  const lessonIds = new Set(lessonsResult.data.map((item) => item.lesson_id));
  const passedModules = new Set(modulesResult.data.filter((item) => item.passed_at).map((item) => item.module_id));
  const completed = minicourseModules.every((module) =>
    passedModules.has(module.id) && module.lessonIds.every((lessonId) => lessonIds.has(lessonId)));
  if (!completed) return { completed: false };

  const { error: completionError } = await supabase
    .from('user_minicourse_completions')
    .upsert({ user_id: userId }, { onConflict: 'user_id', ignoreDuplicates: true });
  if (completionError) return { error: completionError };

  const { error: cyclesError } = await supabase
    .from('user_cycles')
    .update({ state: 'FINAL_VIDEO', state_updated_at: new Date().toISOString() })
    .eq('user_id', userId)
    .eq('status', 'ACTIVE')
    .eq('state', 'LEARNING');
  if (cyclesError) return { error: cyclesError };
  return { completed: true };
}

app.get('/api/v1/health', (req, res) => {
  res.json({ ok: true, service: 'debate-platform-api' });
});

app.get('/api/v1/videos', asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('videos')
    .select('id, title, description, media_type, content_text, youtube_url, youtube_id, duration_seconds, language, status, embeddable, video_category_relations(video_categories(name))')
    .eq('status', 'PUBLISHED')
    .is('deleted_at', null)
    .order('created_at', { ascending: false });

  if (error) return handleDatabaseError(res, error);
  res.json({ items: data.map(toVideo) });
}));

app.get('/api/v1/videos/:id', asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('videos')
    .select('id, title, description, media_type, content_text, youtube_url, youtube_id, duration_seconds, language, status, embeddable, video_category_relations(video_categories(name))')
    .eq('id', req.params.id)
    .eq('status', 'PUBLISHED')
    .is('deleted_at', null)
    .maybeSingle();

  if (error) return handleDatabaseError(res, error);
  if (!data) return res.status(404).json({ code: 'VIDEO_NOT_FOUND', message: 'Debate não encontrado.' });
  res.json({ item: toVideo(data) });
}));

app.get('/api/v1/minicourse/progress', ensureAuth, asyncRoute(async (req, res) => {
  const { progress, error } = await loadMinicourseProgress(req.user.id);
  if (error) return handleDatabaseError(res, error);
  res.json({ progress });
}));

app.post('/api/v1/minicourse/lessons/:lessonId/complete', ensureAuth, asyncRoute(async (req, res) => {
  const { progress: currentProgress, error: progressError } = await loadMinicourseProgress(req.user.id);
  if (progressError) return handleDatabaseError(res, progressError);
  if (!currentProgress.available && !currentProgress.courseCompleted) {
    return res.status(409).json({ code: 'MINICOURSE_LOCKED', message: 'Conclua um questionário inicial antes de começar o minicurso.' });
  }

  const moduleIndex = minicourseModules.findIndex((module) => module.lessonIds.includes(req.params.lessonId));
  if (moduleIndex < 0) {
    return res.status(404).json({ code: 'LESSON_NOT_FOUND', message: 'Aula do minicurso não encontrada.' });
  }

  const module = minicourseModules[moduleIndex];
  const lessonIndex = module.lessonIds.indexOf(req.params.lessonId);
  const { data: existingLesson, error: existingError } = await supabase
    .from('user_minicourse_lessons')
    .select('lesson_id')
    .eq('user_id', req.user.id)
    .eq('lesson_id', req.params.lessonId)
    .maybeSingle();
  if (existingError) return handleDatabaseError(res, existingError);

  if (!existingLesson && lessonIndex > 0) {
    const { data: previousLesson, error } = await supabase
      .from('user_minicourse_lessons')
      .select('lesson_id')
      .eq('user_id', req.user.id)
      .eq('lesson_id', module.lessonIds[lessonIndex - 1])
      .maybeSingle();
    if (error) return handleDatabaseError(res, error);
    if (!previousLesson) {
      return res.status(409).json({ code: 'LESSON_ORDER_INVALID', message: 'Conclua as aulas anteriores antes de avançar.' });
    }
  }

  if (!existingLesson && lessonIndex === 0 && moduleIndex > 0) {
    const { data: previousModule, error } = await supabase
      .from('user_minicourse_modules')
      .select('passed_at')
      .eq('user_id', req.user.id)
      .eq('module_id', minicourseModules[moduleIndex - 1].id)
      .maybeSingle();
    if (error) return handleDatabaseError(res, error);
    if (!previousModule?.passed_at) {
      return res.status(409).json({ code: 'MODULE_ORDER_INVALID', message: 'Aprove o módulo anterior antes de avançar.' });
    }
  }

  if (!existingLesson) {
    const { error } = await supabase
      .from('user_minicourse_lessons')
      .insert({ user_id: req.user.id, lesson_id: req.params.lessonId });
    if (error && error.code !== '23505') return handleDatabaseError(res, error);
  }

  const { progress, error } = await loadMinicourseProgress(req.user.id);
  if (error) return handleDatabaseError(res, error);
  res.json({ progress });
}));

app.post('/api/v1/minicourse/modules/:moduleId/attempts', ensureAuth, asyncRoute(async (req, res) => {
  const { progress: currentProgress, error: progressError } = await loadMinicourseProgress(req.user.id);
  if (progressError) return handleDatabaseError(res, progressError);
  if (!currentProgress.available) {
    return res.status(409).json({ code: 'MINICOURSE_LOCKED', message: 'Conclua um questionário inicial antes de começar o minicurso.' });
  }

  const moduleIndex = minicourseModules.findIndex((item) => item.id === req.params.moduleId);
  if (moduleIndex < 0) {
    return res.status(404).json({ code: 'MODULE_NOT_FOUND', message: 'Módulo do minicurso não encontrado.' });
  }

  if (moduleIndex > 0) {
    const { data: previousModule, error } = await supabase
      .from('user_minicourse_modules')
      .select('passed_at')
      .eq('user_id', req.user.id)
      .eq('module_id', minicourseModules[moduleIndex - 1].id)
      .maybeSingle();
    if (error) return handleDatabaseError(res, error);
    if (!previousModule?.passed_at) {
      return res.status(409).json({ code: 'MODULE_ORDER_INVALID', message: 'Aprove o módulo anterior antes de avançar.' });
    }
  }

  const module = minicourseModules[moduleIndex];
  const answers = req.body?.answers;
  if (!Array.isArray(answers) || answers.length !== module.correctOptions.length
    || answers.some((answer) => !Number.isInteger(answer) || answer < 0 || answer > 2)) {
    return res.status(400).json({ code: 'INVALID_ANSWERS', message: 'Responda cada questão do módulo usando uma alternativa válida.' });
  }

  const { data: completedLessons, error: lessonsError } = await supabase
    .from('user_minicourse_lessons')
    .select('lesson_id')
    .eq('user_id', req.user.id)
    .in('lesson_id', module.lessonIds);
  if (lessonsError) return handleDatabaseError(res, lessonsError);
  const lessonsComplete = completedLessons.length === module.lessonIds.length;
  const correct = answers.filter((answer, index) => answer === module.correctOptions[index]).length;
  const score = Math.round((correct / module.correctOptions.length) * 100);
  const passed = score >= 70 && lessonsComplete;
  const { data: existing, error: existingError } = await supabase
    .from('user_minicourse_modules')
    .select('best_score, attempts, passed_at')
    .eq('user_id', req.user.id)
    .eq('module_id', module.id)
    .maybeSingle();
  if (existingError) return handleDatabaseError(res, existingError);

  const now = new Date().toISOString();
  const { error: saveError } = await supabase
    .from('user_minicourse_modules')
    .upsert({
      user_id: req.user.id,
      module_id: module.id,
      best_score: Math.max(existing?.best_score || 0, score),
      last_score: score,
      last_correct: correct,
      question_count: module.correctOptions.length,
      attempts: (existing?.attempts || 0) + 1,
      passed_at: existing?.passed_at || (passed ? now : null),
      updated_at: now,
    }, { onConflict: 'user_id,module_id' });
  if (saveError) return handleDatabaseError(res, saveError);

  const completion = await completeMinicourseIfEligible(req.user.id);
  if (completion.error) return handleDatabaseError(res, completion.error);
  const { progress, error } = await loadMinicourseProgress(req.user.id);
  if (error) return handleDatabaseError(res, error);
  res.json({
    score,
    correct,
    total: module.correctOptions.length,
    passed: Boolean(existing?.passed_at) || passed,
    lessonsComplete,
    courseCompleted: progress.courseCompleted,
    progress,
  });
}));

app.post('/api/v1/cycles', ensureAuth, asyncRoute(async (req, res) => {
  const { videoId } = req.body || {};
  if (!videoId) {
    return res.status(400).json({ code: 'INVALID_INPUT', message: 'Informe o debate.' });
  }

  const { data: video, error: videoError } = await supabase
    .from('videos')
    .select('id, media_type')
    .eq('id', videoId)
    .eq('status', 'PUBLISHED')
    .is('deleted_at', null)
    .maybeSingle();
  if (videoError) return handleDatabaseError(res, videoError);
  if (!video) return res.status(404).json({ code: 'VIDEO_NOT_FOUND', message: 'Debate não encontrado.' });

  // Verificar se o usuário já concluiu o minicurso (obrigatório para iniciar um debate que não seja o primeiro)
  const { data: minicourseCompletion } = await supabase
    .from('user_minicourse_completions')
    .select('user_id')
    .eq('user_id', req.user.id)
    .maybeSingle();

  if (!minicourseCompletion) {
    // O "primeiro debate" é o debate publicado mais antigo (menor created_at).
    // Apenas ele fica liberado sem o minicurso; os demais exigem o minicurso concluído.
    const { data: firstVideo, error: firstError } = await supabase
      .from('videos')
      .select('id')
      .eq('status', 'PUBLISHED')
      .is('deleted_at', null)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (firstError) return handleDatabaseError(res, firstError);

    if (firstVideo && firstVideo.id !== videoId) {
      return res.status(409).json({
        code: 'MINICOURSE_REQUIRED',
        message: 'Complete o minicurso antes de iniciar este debate.',
      });
    }
  }

  const { data: quiz, error: quizError } = await supabase
    .from('quizzes')
    .select('id')
    .eq('video_id', videoId)
    .eq('status', 'APPROVED')
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (quizError) return handleDatabaseError(res, quizError);
  if (!quiz) return res.status(409).json({ code: 'QUIZ_NOT_AVAILABLE', message: 'Este debate ainda n�o possui question�rio aprovado.' });

  // Debates escritos (TEXT) começam em INITIAL_READING; vídeos em INITIAL_VIDEO
  const initialState = video.media_type === 'TEXT' ? 'INITIAL_READING' : 'INITIAL_VIDEO';

  const { data: existing, error: existingError } = await supabase
    .from('user_cycles')
    .select('*')
    .eq('user_id', req.user.id)
    .eq('video_id', videoId)
    .eq('status', 'ACTIVE')
    .maybeSingle();
  if (existingError) return handleDatabaseError(res, existingError);
  if (existing) return res.json({ item: toCycle(existing) });

  const { data: previousCycle, error: previousError } = await supabase
    .from('user_cycles')
    .select('cycle_number')
    .eq('user_id', req.user.id)
    .eq('video_id', videoId)
    .order('cycle_number', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (previousError) return handleDatabaseError(res, previousError);

  const { data: cycle, error: insertError } = await supabase
    .from('user_cycles')
    .insert({
      user_id: req.user.id,
      video_id: videoId,
      quiz_id: quiz.id,
      cycle_number: (previousCycle?.cycle_number || 0) + 1,
      state: initialState,
      status: 'ACTIVE',
    })
    .select('*')
    .single();

  if (insertError) {
    if (insertError.code === '23505') {
      return res.status(409).json({ code: 'ACTIVE_CYCLE_EXISTS', message: 'Já existe um ciclo ativo para este debate.' });
    }
    return handleDatabaseError(res, insertError);
  }

  res.status(201).json({ item: toCycle(cycle) });
}));

app.get('/api/v1/cycles/:id', ensureAuth, asyncRoute(async (req, res) => {
  const { data, error } = await getCycle(req.params.id, req.user.id);
  if (error) return handleDatabaseError(res, error);
  if (!data) return res.status(404).json({ code: 'CYCLE_NOT_FOUND', message: 'Ciclo não encontrado.' });
  res.json({ item: toCycle(data) });
}));

app.post('/api/v1/cycles/:id/refresh-stage', ensureAuth, asyncRoute(async (req, res) => {
  const { data: cycle, error } = await getCycle(req.params.id, req.user.id);
  if (error) return handleDatabaseError(res, error);
  if (!cycle) return res.status(404).json({ code: 'CYCLE_NOT_FOUND', message: 'Ciclo não encontrado.' });

  const nextState = cycle.state === 'INITIAL_VIDEO'
    ? 'INITIAL_QUIZ'
    : cycle.state === 'FINAL_VIDEO'
      ? 'FINAL_QUIZ'
      : cycle.state;
  if (nextState === cycle.state) return res.json({ item: toCycle(cycle) });

  const { data, error: updateError } = await supabase
    .from('user_cycles')
    .update({ state: nextState, state_updated_at: new Date().toISOString() })
    .eq('id', cycle.id)
    .eq('user_id', req.user.id)
    .eq('status', 'ACTIVE')
    .eq('state', cycle.state)
    .select('*')
    .maybeSingle();
  if (updateError) return handleDatabaseError(res, updateError);
  if (data) return res.json({ item: toCycle(data) });

  const refreshed = await getCycle(cycle.id, req.user.id);
  if (refreshed.error) return handleDatabaseError(res, refreshed.error);
  res.json({ item: toCycle(refreshed.data) });
}));

app.post('/api/v1/cycles/:id/video-events', ensureAuth, asyncRoute(async (req, res) => {
  const { data: cycle, error: cycleError } = await getCycle(req.params.id, req.user.id);
  if (cycleError) return handleDatabaseError(res, cycleError);
  if (!cycle) return res.status(404).json({ code: 'CYCLE_NOT_FOUND', message: 'Ciclo não encontrado.' });

  if (!['INITIAL_VIDEO', 'FINAL_VIDEO'].includes(cycle.state)) {
    return res.status(409).json({ code: 'VIDEO_NOT_REQUIRED', message: 'A reprodução não está liberada nesta etapa do ciclo.' });
  }

  const events = req.body?.events;
  if (!Array.isArray(events) || events.length < 1 || events.length > 100) {
    return res.status(400).json({ code: 'INVALID_EVENTS', message: 'Envie de 1 a 100 eventos de vídeo.' });
  }

  const stage = cycle.state === 'FINAL_VIDEO' ? 'FINAL' : 'INITIAL';

  const rows = [];
  for (const event of events) {
    const eventType = String(event.type || '').toUpperCase();
    const position = Number(event.position);
    const playbackRate = Number(event.playbackRate || 1);
    if (!['PLAY', 'PAUSE', 'SEEK', 'ENDED', 'HEARTBEAT'].includes(eventType)
      || !Number.isFinite(position) || position < 0
      || position > 24 * 60 * 60
      || !Number.isFinite(playbackRate) || playbackRate <= 0 || playbackRate > 2) {
      return res.status(400).json({ code: 'INVALID_EVENT', message: 'Um ou mais eventos de vídeo são inválidos.' });
    }
    rows.push({
      cycle_id: cycle.id,
      stage,
      event_type: eventType,
      position_seconds: position,
      playback_rate: playbackRate,
      client_ts: event.timestamp || new Date().toISOString(),
    });
  }

  const { error: insertError } = await supabase.from('video_watch_events').insert(rows);
  if (insertError) return handleDatabaseError(res, insertError);

  const { data: watchEvents, error: watchEventsError } = await supabase
    .from('video_watch_events')
    .select('event_type, position_seconds, playback_rate, server_ts')
    .eq('cycle_id', cycle.id)
    .eq('stage', stage)
    .order('server_ts', { ascending: true });
  if (watchEventsError) return handleDatabaseError(res, watchEventsError);

  const uniqueSecondsWatched = calculateUniqueWatchedSeconds(watchEvents);
  const completed = hasVideoEnded(rows);
  const { data: previousProgress, error: progressReadError } = await supabase
    .from('video_progress')
    .select('completed_at')
    .eq('cycle_id', cycle.id)
    .eq('stage', stage)
    .maybeSingle();
  if (progressReadError) return handleDatabaseError(res, progressReadError);

  const { error: progressError } = await supabase
    .from('video_progress')
    .upsert({
      cycle_id: cycle.id,
      stage,
      unique_seconds_watched: uniqueSecondsWatched,
      completed_at: completed ? (previousProgress?.completed_at || new Date().toISOString()) : previousProgress?.completed_at || null,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'cycle_id,stage' });
  if (progressError) return handleDatabaseError(res, progressError);

  let updatedCycle = cycle;
  if (completed) {
    const nextState = cycle.state === 'INITIAL_VIDEO'
      ? 'INITIAL_QUIZ'
      : cycle.state === 'FINAL_VIDEO'
        ? 'FINAL_QUIZ'
        : cycle.state;

    if (nextState !== cycle.state) {
      const { data, error } = await supabase
        .from('user_cycles')
        .update({
          state: nextState,
          state_updated_at: new Date().toISOString(),
        })
        .eq('id', cycle.id)
        .eq('user_id', req.user.id)
        .eq('state', cycle.state)
        .select('*')
        .maybeSingle();
      if (error) return handleDatabaseError(res, error);
      if (data) updatedCycle = data;
    }
  }

  res.json({ ok: true, received: rows.length, cycle: toCycle(updatedCycle) });
}));

app.get('/api/v1/cycles/:id/video-progress', ensureAuth, asyncRoute(async (req, res) => {
  const { data: cycle, error: cycleError } = await getCycle(req.params.id, req.user.id);
  if (cycleError) return handleDatabaseError(res, cycleError);
  if (!cycle) return res.status(404).json({ code: 'CYCLE_NOT_FOUND', message: 'Ciclo não encontrado.' });

  const { data, error } = await supabase
    .from('video_progress')
    .select('stage, unique_seconds_watched, completed_at')
    .eq('cycle_id', cycle.id);
  if (error) return handleDatabaseError(res, error);
  res.json({ items: data });
}));

// Progresso de leitura para debates escritos (equivalente ao video-events)
app.post('/api/v1/cycles/:id/reading-events', ensureAuth, asyncRoute(async (req, res) => {
  const { data: cycle, error: cycleError } = await getCycle(req.params.id, req.user.id);
  if (cycleError) return handleDatabaseError(res, cycleError);
  if (!cycle) return res.status(404).json({ code: 'CYCLE_NOT_FOUND', message: 'Ciclo não encontrado.' });
  if (!['INITIAL_VIDEO', 'FINAL_VIDEO', 'INITIAL_READING', 'FINAL_READING'].includes(cycle.state)) {
    return res.status(409).json({ code: 'CYCLE_STATE_INVALID', message: 'A leitura não está disponível nesta etapa.' });
  }

  const percent = Number(req.body?.percent);
  const completed = Boolean(req.body?.completed);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    return res.status(400).json({ code: 'INVALID_PERCENT', message: 'Percentual de leitura inválido.' });
  }

  const { error: progressError } = await supabase
    .from('reading_progress')
    .upsert({
      cycle_id: cycle.id,
      stage: cycle.state,
      unique_percent: Math.round(percent),
      completed_at: completed ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'cycle_id,stage' });
  if (progressError) return handleDatabaseError(res, progressError);

  let updatedCycle = cycle;
  // Só avança a etapa quando o usuário confirmar 100% da leitura
  if (completed && Math.round(percent) >= 100) {
    const nextState = cycle.state === 'INITIAL_VIDEO' || cycle.state === 'INITIAL_READING' ? 'INITIAL_QUIZ' : cycle.state === 'FINAL_VIDEO' || cycle.state === 'FINAL_READING' ? 'FINAL_QUIZ' : cycle.state;
    if (nextState !== cycle.state) {
      const { data, error } = await supabase
        .from('user_cycles')
        .update({ state: nextState, state_updated_at: new Date().toISOString() })
        .eq('id', cycle.id)
        .eq('user_id', req.user.id)
        .eq('state', cycle.state)
        .select('*')
        .maybeSingle();
      if (error) return handleDatabaseError(res, error);
      if (data) updatedCycle = data;
    }
  }

  res.json({ ok: true, cycle: toCycle(updatedCycle) });
}));

app.post('/api/v1/cycles/:id/attempts', ensureAuth, asyncRoute(async (req, res) => {
  const { data: cycle, error: cycleError } = await getCycle(req.params.id, req.user.id);
  if (cycleError) return handleDatabaseError(res, cycleError);
  if (!cycle) return res.status(404).json({ code: 'CYCLE_NOT_FOUND', message: 'Ciclo não encontrado.' });

  const attemptType = String(req.body?.attemptType || 'initial').toUpperCase();
  if (!['INITIAL', 'FINAL'].includes(attemptType)) {
    return res.status(400).json({ code: 'INVALID_ATTEMPT_TYPE', message: 'A tentativa deve ser INITIAL ou FINAL.' });
  }

  const requiredState = attemptType === 'INITIAL' ? 'INITIAL_QUIZ' : 'FINAL_QUIZ';
  if (cycle.state !== requiredState) {
    return res.status(409).json({ code: 'CYCLE_STATE_INVALID', message: 'A avaliação não está liberada nesta etapa do ciclo.' });
  }

  const { data: existing, error: existingError } = await supabase
    .from('quiz_attempts')
    .select('id, cycle_id, quiz_id, attempt_type, status, started_at')
    .eq('cycle_id', cycle.id)
    .eq('attempt_type', attemptType)
    .maybeSingle();
  if (existingError) return handleDatabaseError(res, existingError);

  let attempt = existing;
  let orderRows;
  let createdAttempt = false;
  if (attempt) {
    if (attempt.status !== 'IN_PROGRESS') {
      return res.status(409).json({ code: 'ATTEMPT_ALREADY_SUBMITTED', message: 'Esta tentativa já foi enviada.' });
    }
    const { data, error } = await supabase
      .from('attempt_question_order')
      .select('question_id, position, option_order')
      .eq('attempt_id', attempt.id)
      .order('position');
    if (error) return handleDatabaseError(res, error);
    orderRows = data;
    if (!orderRows.length) {
      return res.status(409).json({ code: 'ATTEMPT_INITIALIZING', message: 'A avaliação está sendo preparada. Tente novamente em instantes.' });
    }
  } else {
    const idempotencyKey = req.body?.idempotencyKey || `${cycle.id}:${attemptType}`;
    const { data, error } = await supabase
      .from('quiz_attempts')
      .insert({
        cycle_id: cycle.id,
        quiz_id: cycle.quiz_id,
        attempt_type: attemptType,
        idempotency_key: idempotencyKey,
      })
      .select('id, cycle_id, quiz_id, attempt_type, status, started_at')
      .single();
    if (error?.code === '23505') {
      const { data: concurrentAttempt, error: recoveryError } = await supabase
        .from('quiz_attempts')
        .select('id, cycle_id, quiz_id, attempt_type, status, started_at')
        .eq('cycle_id', cycle.id)
        .eq('attempt_type', attemptType)
        .maybeSingle();
      if (recoveryError) return handleDatabaseError(res, recoveryError);
      if (!concurrentAttempt) return handleDatabaseError(res, error);
      if (concurrentAttempt.status !== 'IN_PROGRESS') {
        return res.status(409).json({ code: 'ATTEMPT_ALREADY_SUBMITTED', message: 'Esta tentativa já foi enviada.' });
      }

      attempt = concurrentAttempt;
      const { data: concurrentOrder, error: concurrentOrderError } = await supabase
        .from('attempt_question_order')
        .select('question_id, position, option_order')
        .eq('attempt_id', attempt.id)
        .order('position');
      if (concurrentOrderError) return handleDatabaseError(res, concurrentOrderError);
      orderRows = concurrentOrder;
      if (!orderRows.length) {
        return res.status(409).json({ code: 'ATTEMPT_INITIALIZING', message: 'A avaliação está sendo preparada. Tente novamente em instantes.' });
      }
    } else {
      if (error) return handleDatabaseError(res, error);
      attempt = data;
      createdAttempt = true;

      const { data: questions, error: questionsError } = await supabase
        .from('questions')
        .select('id, question_options(id)')
        .eq('quiz_id', cycle.quiz_id);
      if (questionsError) return handleDatabaseError(res, questionsError);
      if (!questions.length) {
        return res.status(409).json({ code: 'QUIZ_EMPTY', message: 'O questionário aprovado não possui questões.' });
      }

      orderRows = shuffle(questions).map((question, index) => ({
        attempt_id: attempt.id,
        question_id: question.id,
        position: index + 1,
        option_order: shuffle(question.question_options.map((option) => option.id)),
      }));
      const { error: orderError } = await supabase.from('attempt_question_order').insert(orderRows);
      if (orderError) return handleDatabaseError(res, orderError);
    }
  }

  const questionIds = (orderRows || []).map((row) => row.question_id);
  const { data: questions, error: questionsError } = await supabase
    .from('questions')
    .select('id, statement, category, difficulty, question_options(id, content)')
    .in('id', questionIds);
  if (questionsError) return handleDatabaseError(res, questionsError);

  const questionById = new Map(questions.map((question) => [question.id, question]));
  const safeQuestions = orderRows.map((row) => {
    const question = questionById.get(row.question_id);
    const optionsById = new Map(question.question_options.map((option) => [option.id, option]));
    return {
      id: question.id,
      statement: question.statement,
      category: question.category,
      difficulty: question.difficulty,
      options: row.option_order.map((id) => optionsById.get(id)).filter(Boolean)
        .map((option) => ({ id: option.id, text: option.content })),
    };
  });

  res.status(createdAttempt ? 201 : 200).json({
    item: {
      id: attempt.id,
      cycleId: attempt.cycle_id,
      quizId: attempt.quiz_id,
      attemptType: attempt.attempt_type.toLowerCase(),
      status: attempt.status,
      startedAt: attempt.started_at,
      questions: safeQuestions,
    },
  });
}));

app.post('/api/v1/attempts/:id/submit', ensureAuth, asyncRoute(async (req, res) => {
  const { data: attempt, error: attemptError } = await supabase
    .from('quiz_attempts')
    .select('id, cycle_id, quiz_id, attempt_type, status, user_cycles!inner(user_id, state)')
    .eq('id', req.params.id)
    .eq('user_cycles.user_id', req.user.id)
    .maybeSingle();
  if (attemptError) return handleDatabaseError(res, attemptError);
  if (!attempt) return res.status(404).json({ code: 'ATTEMPT_NOT_FOUND', message: 'Tentativa não encontrada.' });

  if (attempt.status === 'SUBMITTED') {
    const { data: answers, error: answersError } = await supabase
      .from('user_answers')
      .select('is_correct')
      .eq('attempt_id', attempt.id);
    if (answersError) return handleDatabaseError(res, answersError);
    const correct = answers.filter((answer) => answer.is_correct).length;
    return res.json({
      attemptId: attempt.id,
      attemptType: attempt.attempt_type.toLowerCase(),
      score: answers.length ? Math.round((correct / answers.length) * 100) : 0,
      correct,
      total: answers.length,
      visibility: attempt.attempt_type === 'FINAL' ? 'FINAL_GABARITO_VISIBLE' : 'INITIAL_ONLY_SCORE_VISIBLE',
    });
  }
  if (attempt.status !== 'IN_PROGRESS') {
    return res.status(409).json({ code: 'ATTEMPT_NOT_ACTIVE', message: 'Esta tentativa não está ativa.' });
  }

  const answers = req.body?.answers;
  if (!Array.isArray(answers) || answers.length === 0) {
    return res.status(400).json({ code: 'INVALID_ANSWERS', message: 'Envie as respostas da avaliação.' });
  }

  const { data: questionOrder, error: orderError } = await supabase
    .from('attempt_question_order')
    .select('question_id')
    .eq('attempt_id', attempt.id);
  if (orderError) return handleDatabaseError(res, orderError);
  const orderIds = new Set(questionOrder.map((row) => row.question_id));
  const submittedIds = new Set(answers.map((answer) => answer.questionId));
  if (answers.length !== orderIds.size || submittedIds.size !== answers.length
    || answers.some((answer) => !orderIds.has(answer.questionId) || !answer.selectedOptionId)) {
    return res.status(400).json({ code: 'INVALID_ANSWERS', message: 'Responda cada questão uma única vez usando uma alternativa válida.' });
  }

  const answerRows = [];
  for (const answer of answers) {
    const { data: selectedOption, error: optionError } = await supabase
      .from('question_options')
      .select('id')
      .eq('question_id', answer.questionId)
      .eq('id', answer.selectedOptionId)
      .maybeSingle();
    if (optionError) return handleDatabaseError(res, optionError);
    if (!selectedOption) {
      return res.status(400).json({ code: 'INVALID_OPTION', message: 'Uma alternativa não pertence à questão informada.' });
    }

    const { data: key, error: keyError } = await supabase
      .from('question_answer_keys')
      .select('correct_option_id')
      .eq('question_id', answer.questionId)
      .maybeSingle();
    if (keyError) return handleDatabaseError(res, keyError);
    if (!key) return res.status(409).json({ code: 'ANSWER_KEY_MISSING', message: 'O gabarito de uma questão está indisponível.' });
    answerRows.push({
      attempt_id: attempt.id,
      quiz_id: attempt.quiz_id,
      question_id: answer.questionId,
      selected_option_id: answer.selectedOptionId,
      is_correct: key.correct_option_id === answer.selectedOptionId,
    });
  }

  const { error: answersInsertError } = await supabase.from('user_answers').insert(answerRows);
  if (answersInsertError) return handleDatabaseError(res, answersInsertError);

  const correct = answerRows.filter((answer) => answer.is_correct).length;
  const score = Math.round((correct / answerRows.length) * 100);
  const submittedAt = new Date().toISOString();
  let nextState = 'COMPLETED';
  if (attempt.attempt_type === 'INITIAL') {
    const { data: courseCompletion, error: completionError } = await supabase
      .from('user_minicourse_completions')
      .select('user_id')
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (completionError) return handleDatabaseError(res, completionError);
    nextState = courseCompletion ? 'FINAL_VIDEO' : 'LEARNING';
  }
  const { error: updateAttemptError } = await supabase
    .from('quiz_attempts')
    .update({
      status: 'SUBMITTED',
      score,
      submitted_at: submittedAt,
      duration_seconds: 0,
    })
    .eq('id', attempt.id);
  if (updateAttemptError) return handleDatabaseError(res, updateAttemptError);

  const { error: updateCycleError } = await supabase
    .from('user_cycles')
    .update({
      state: nextState,
      status: nextState === 'COMPLETED' ? 'COMPLETED' : 'ACTIVE',
      state_updated_at: submittedAt,
      completed_at: nextState === 'COMPLETED' ? submittedAt : null,
    })
    .eq('id', attempt.cycle_id);
  if (updateCycleError) return handleDatabaseError(res, updateCycleError);

  const response = {
    attemptId: attempt.id,
    attemptType: attempt.attempt_type.toLowerCase(),
    score,
    correct,
    total: answerRows.length,
    passed: score >= 70,
    cycleState: nextState,
    visibility: attempt.attempt_type === 'FINAL' ? 'FINAL_GABARITO_VISIBLE' : 'INITIAL_ONLY_SCORE_VISIBLE',
  };

  if (attempt.attempt_type === 'FINAL') {
    const { data: feedback, error: feedbackError } = await supabase
      .from('questions')
      .select('id, explanation, question_answer_keys(correct_option_id)')
      .eq('quiz_id', attempt.quiz_id);
    if (feedbackError) return handleDatabaseError(res, feedbackError);
    response.feedback = feedback;
  }

  res.json(response);
}));

app.get('/api/v1/quizzes', ensureAuth, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('quizzes')
    .select('id, video_id, version, questions(id, category), videos!inner(title, status, deleted_at)')
    .eq('status', 'APPROVED')
    .eq('videos.status', 'PUBLISHED')
    .is('videos.deleted_at', null)
    .order('created_at', { ascending: false });
  if (error) return handleDatabaseError(res, error);

  res.json({
    items: data.map((quiz) => ({
      id: quiz.id,
      videoId: quiz.video_id,
      videoTitle: quiz.videos.title,
      version: quiz.version,
      questionCount: quiz.questions.length,
      categories: [...new Set(quiz.questions.map((question) => question.category))],
    })),
  });
}));

app.get('/api/v1/lessons/modules', ensureAuth, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('lesson_modules')
    .select('id, title, description, lesson_module_relations(position, lessons!inner(id, title, description, video_url, category, version, status))')
    .eq('status', 'PUBLISHED')
    .eq('lesson_module_relations.lessons.status', 'PUBLISHED')
    .order('created_at', { ascending: false });
  if (error) return handleDatabaseError(res, error);

  res.json({
    items: data.map((module) => ({
      id: module.id,
      title: module.title,
      description: module.description,
      lessons: module.lesson_module_relations
        .sort((left, right) => left.position - right.position)
        .map(({ lessons: lesson }) => ({
          id: lesson.id,
          title: lesson.title,
          description: lesson.description,
          videoUrl: lesson.video_url,
          category: lesson.category,
          version: lesson.version,
        })),
    })),
  });
}));

app.get('/api/v1/reports/me', ensureAuth, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('quiz_attempts')
    .select('id, attempt_type, status, score, started_at, submitted_at, user_cycles!inner(id, user_id, video_id, cycle_number, videos(title))')
    .eq('user_cycles.user_id', req.user.id)
    .order('started_at', { ascending: false });
  if (error) return handleDatabaseError(res, error);

  // Buscar respostas por dimensao para cada tentativa
  const attemptIds = data.filter((a) => a.status === 'SUBMITTED').map((a) => a.id);
  const answersByAttempt = new Map();
  if (attemptIds.length) {
    const { data: answers, error: ansError } = await supabase
      .from('user_answers')
      .select('attempt_id, is_correct, questions!inner(dimension)')
      .in('attempt_id', attemptIds);
    if (ansError) return handleDatabaseError(res, ansError);
    for (const a of answers || []) {
      const dim = a.questions?.dimension || 'CAPACIDADE_CRITICA';
      const entry = answersByAttempt.get(a.attempt_id) || {};
      if (!entry[dim]) entry[dim] = { total: 0, correct: 0 };
      entry[dim].total += 1;
      if (a.is_correct) entry[dim].correct += 1;
      answersByAttempt.set(a.attempt_id, entry);
    }
  }

  const attemptsByCycle = new Map();
  for (const attempt of data) {
    if (attempt.status !== 'SUBMITTED' || attempt.score == null) continue;
    const cycle = attempt.user_cycles;
    const pair = attemptsByCycle.get(cycle.id) || {
      cycleId: cycle.id,
      cycleNumber: cycle.cycle_number,
      videoId: cycle.video_id,
      videoTitle: cycle.videos?.title || 'Debate',
    };
    const dims = answersByAttempt.get(attempt.id) || {};
    const byDimension = {};
    for (const [dim, v] of Object.entries(dims)) {
      byDimension[dim] = v.total ? Math.round((v.correct / v.total) * 100) : 0;
    }
    pair[attempt.attempt_type.toLowerCase()] = {
      score: Number(attempt.score),
      submittedAt: attempt.submitted_at,
      byDimension,
    };
    attemptsByCycle.set(cycle.id, pair);
  }
  const items = [...attemptsByCycle.values()]
    .filter((pair) => pair.initial && pair.final)
    .map((pair) => ({
      ...pair,
      difference: pair.final.score - pair.initial.score,
      byDimension: computeDimensionGain(pair.initial, pair.final),
    }));

  function computeDimensionGain(initial, final) {
    const dims = ['CAPACIDADE_CRITICA', 'ANALISE_DISCURSO', 'CONHECIMENTO_TECNICO'];
    const result = {};
    for (const dim of dims) {
      const i = initial.byDimension?.[dim];
      const f = final.byDimension?.[dim];
      if (i != null && f != null) result[dim] = f - i;
    }
    return result;
  }

  res.json({
    items,
  });
}));

app.get('/api/v1/admin/ai-jobs', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('ai_jobs')
    .select('id, status, cost_estimate, job_type, step, attempts, error_message, created_at, videos(title)')
    .order('created_at', { ascending: false });
  if (error) return handleDatabaseError(res, error);
  res.json({
    items: data.map((job) => ({
      id: job.id,
      status: job.status,
      costEstimate: job.cost_estimate,
      type: job.job_type,
      step: job.step,
      attempts: job.attempts,
      errorMessage: job.error_message,
      videoTitle: job.videos?.title || null,
      createdAt: job.created_at,
    })),
  });
}));

app.get('/api/v1/admin/videos', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('videos')
    .select('id, title, description, media_type, content_text, youtube_url, youtube_id, duration_seconds, language, status, embeddable, difficulty_level, equivalence_group, video_category_relations(video_categories(name))')
    .is('deleted_at', null)
    .order('created_at', { ascending: false });
  if (error) return handleDatabaseError(res, error);
  res.json({ items: data.map(toVideo) });
}));

app.post('/api/v1/admin/videos', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const { title, description, mediaType = 'VIDEO', contentText, youtubeUrl, duration, language, rightsBasis, categories = [], difficultyLevel, equivalenceGroup } = req.body || {};
  const normalizedMediaType = String(mediaType).toUpperCase() === 'TEXT' ? 'TEXT' : 'VIDEO';

  if (!title || !rightsBasis) {
    return res.status(400).json({
      code: 'INVALID_INPUT',
      message: 'Informe título e declaração da base de direitos do conteúdo.',
    });
  }

  if (normalizedMediaType === 'TEXT') {
    if (typeof contentText !== 'string' || contentText.trim().length < 50) {
      return res.status(400).json({
        code: 'INVALID_CONTENT_TEXT',
        message: 'Debates escritos precisam de um texto com pelo menos 50 caracteres.',
      });
    }
  } else if (!youtubeUrl || !Number.isInteger(Number(duration)) || Number(duration) <= 0) {
    return res.status(400).json({
      code: 'INVALID_INPUT',
      message: 'Informe URL, duração positiva e declaração da base de direitos do conteúdo.',
    });
  }

  let youtubeId = null;
  let youtubeUrlValue = null;
  if (normalizedMediaType === 'VIDEO') {
    try {
      const url = new URL(youtubeUrl);
      if (url.hostname === 'youtu.be') youtubeId = url.pathname.slice(1);
      else if (['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(url.hostname)) youtubeId = url.searchParams.get('v');
    } catch {
      return res.status(400).json({ code: 'INVALID_YOUTUBE_URL', message: 'Informe uma URL válida do YouTube.' });
    }
    if (!youtubeId || !/^[A-Za-z0-9_-]{11}$/.test(youtubeId)) {
      return res.status(400).json({ code: 'INVALID_YOUTUBE_URL', message: 'A URL não contém um ID válido de vídeo do YouTube.' });
    }
    youtubeUrlValue = youtubeUrl;
    const { data: existingVideo, error: existingVideoError } = await supabase
      .from('videos')
      .select('id, title, status')
      .eq('youtube_id', youtubeId)
      .maybeSingle();
    if (existingVideoError) return handleDatabaseError(res, existingVideoError);
    if (existingVideo) {
      return res.status(409).json({
        code: 'VIDEO_ALREADY_EXISTS',
        message: `Este vídeo já está cadastrado como �S${existingVideo.title}⬝ (${existingVideo.status.toLowerCase()}).`,
      });
    }
  }

  if (!Array.isArray(categories) || categories.some((category) => typeof category !== 'string' || !category.trim())) {
    return res.status(400).json({ code: 'INVALID_CATEGORIES', message: 'Categorias inválidas.' });
  }

  const normalizedDifficulty = Number.isInteger(Number(difficultyLevel)) && Number(difficultyLevel) >= 1 && Number(difficultyLevel) <= 5
    ? Number(difficultyLevel)
    : 1;

  const { data, error } = await supabase
    .from('videos')
    .insert({
      title,
      description: description || '',
      media_type: normalizedMediaType,
      content_text: normalizedMediaType === 'TEXT' ? contentText.trim() : null,
      youtube_url: youtubeUrlValue,
      youtube_id: youtubeId,
      duration_seconds: normalizedMediaType === 'TEXT' ? 0 : Number(duration),
      language: language || 'pt-BR',
      rights_basis: rightsBasis,
      difficulty_level: normalizedDifficulty,
      equivalence_group: typeof equivalenceGroup === 'string' && equivalenceGroup.trim() ? equivalenceGroup.trim() : null,
      status: 'DRAFT',
      created_by: req.user.id,
    })
    .select('id, title, description, media_type, content_text, youtube_url, youtube_id, duration_seconds, language, status, embeddable, difficulty_level, equivalence_group')
    .single();
  if (error?.code === '23505') {
    return res.status(409).json({
      code: 'VIDEO_ALREADY_EXISTS',
      message: 'Este vídeo já foi cadastrado. Verifique a lista de debates antes de tentar novamente.',
    });
  }
  if (error) return handleDatabaseError(res, error);
  await audit(req, 'VIDEO_CREATE', 'video', data.id, { title });

  if (categories.length) {
    const { data: categoryRows, error: categoryError } = await supabase
      .from('video_categories')
      .upsert(categories.map((name) => ({ name: name.trim() })), { onConflict: 'name' })
      .select('id');
    if (categoryError) return handleDatabaseError(res, categoryError);

    const relations = categoryRows.map((category) => ({ video_id: data.id, category_id: category.id }));
    const { error: relationError } = await supabase.from('video_category_relations').insert(relations);
    if (relationError) return handleDatabaseError(res, relationError);
  }

  res.status(201).json({ item: toVideo(data) });
}));

// ---------------------------------------------------------------------------
// Rotas administrativas (todas exigem ensureAuth + ensureAdmin)
// ---------------------------------------------------------------------------
const MIN_AGGREGATE_SAMPLE = 5; // n mínimo para exibir médias agregadas (especificação 5.5)

// Registro de auditoria; falha de gravação é logada, mas não derruba a ação.
async function audit(req, action, entityType, entityId, metadata = {}) {
  const { error } = await supabase.from('audit_logs').insert({
    actor_id: req.user.id, action, entity_type: entityType, entity_id: entityId, metadata,
  });
  if (error) console.error('Falha ao gravar auditoria:', error.message);
}

const averageOf = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

app.get('/api/v1/admin/reports/overview', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const [users, videos, approved, pending, cycles, attempts, jobs] = await Promise.all([
    supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('status', 'ACTIVE'),
    supabase.from('videos').select('status').is('deleted_at', null),
    supabase.from('quizzes').select('id', { count: 'exact', head: true }).eq('status', 'APPROVED'),
    supabase.from('quizzes').select('id', { count: 'exact', head: true }).eq('status', 'PENDING_REVIEW'),
    supabase.from('user_cycles').select('id, state, status'),
    supabase.from('quiz_attempts').select('cycle_id, attempt_type, score').eq('status', 'SUBMITTED'),
    supabase.from('ai_jobs').select('id', { count: 'exact', head: true }).eq('status', 'RUNNING'),
  ]);
  const errors = [users, videos, approved, pending, cycles, attempts, jobs].map((result) => result.error).filter(Boolean);
  if (errors.length) return handleDatabaseError(res, errors[0]);

  // Pares inicial/final por ciclo (somente ciclos com as duas avaliações enviadas).
  const byCycle = new Map();
  for (const attempt of attempts.data) {
    const entry = byCycle.get(attempt.cycle_id) || {};
    entry[attempt.attempt_type] = Number(attempt.score);
    byCycle.set(attempt.cycle_id, entry);
  }
  const pairs = [...byCycle.values()].filter((entry) => entry.INITIAL != null && entry.FINAL != null);
  const visible = pairs.length >= MIN_AGGREGATE_SAMPLE;
  const gains = pairs.filter((pair) => pair.INITIAL < 100).map((pair) => (pair.FINAL - pair.INITIAL) / (100 - pair.INITIAL));

  const funnel = {};
  for (const cycle of cycles.data) {
    const key = cycle.status === 'ABANDONED' ? 'ABANDONED' : cycle.state;
    funnel[key] = (funnel[key] || 0) + 1;
  }
  const completedCycles = cycles.data.filter((cycle) => cycle.status === 'COMPLETED').length;

  res.json({
    totalUsers: users.count || 0,
    totalVideos: videos.data.length,
    publishedVideos: videos.data.filter((video) => video.status === 'PUBLISHED').length,
    approvedQuizzes: approved.count || 0,
    pendingQuizzes: pending.count || 0,
    totalCycles: cycles.data.length,
    completedCycles,
    completionRate: cycles.data.length ? (completedCycles / cycles.data.length) * 100 : null,
    activeJobs: jobs.count || 0,
    minSample: MIN_AGGREGATE_SAMPLE,
    funnel,
    outcomes: {
      sampleSize: pairs.length,
      visible,
      avgInitial: visible ? averageOf(pairs.map((pair) => pair.INITIAL)) : null,
      avgFinal: visible ? averageOf(pairs.map((pair) => pair.FINAL)) : null,
      avgVariation: visible ? averageOf(pairs.map((pair) => pair.FINAL - pair.INITIAL)) : null,
      avgNormalizedGain: visible ? averageOf(gains) : null,
    },
  });
}));

app.patch('/api/v1/admin/videos/:id', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const videoId = req.params.id;
  const { status, title, description, mediaType, contentText, youtubeUrl, duration, categories, difficultyLevel, equivalenceGroup } = req.body || {};

  const updateData = {};
  if (title !== undefined) updateData.title = title.trim();
  if (description !== undefined) updateData.description = description.trim();
  if (status !== undefined) {
    if (!['DRAFT', 'PUBLISHED', 'ARCHIVED'].includes(status)) {
      return res.status(400).json({ code: 'INVALID_STATUS', message: 'Status inválido.' });
    }
    updateData.status = status;
  }
  if (mediaType !== undefined) updateData.media_type = mediaType;
  if (contentText !== undefined) {
    if (mediaType === 'TEXT') {
      updateData.content_text = contentText.trim();
      if (updateData.content_text.length < 10) {
        return res.status(400).json({ code: 'INVALID_CONTENT', message: 'O conteúdo do debate em texto deve ter pelo menos 10 caracteres.' });
      }
    } else {
      updateData.content_text = null;
    }
  }
  if (youtubeUrl !== undefined) updateData.youtube_url = youtubeUrl.trim();
  if (duration !== undefined) updateData.duration_seconds = Number(duration);
  if (categories !== undefined) {
    const catRows = await supabase.from('video_categories').select('id, name').in('name', categories.filter(Boolean));
    if (catRows.error) return handleDatabaseError(res, catRows.error);
    const knownNames = new Set((catRows.data || []).map(c => c.name));
    const catByName = Object.fromEntries((catRows.data || []).map(c => [c.name, c.id]));
    for (const name of categories.filter(Boolean)) {
      if (!knownNames.has(name)) {
        const { data: inserted, error: insertError } = await supabase.from('video_categories').insert({ name }).select('id, name').single();
        if (insertError) return handleDatabaseError(res, insertError);
        if (inserted) {
          catByName[name] = inserted.id;
          knownNames.add(name);
        }
      }
    }
    // Limpar relações antigas e inserir novas
    const { error: delError } = await supabase.from('video_category_relations').delete().eq('video_id', videoId);
    if (delError) return handleDatabaseError(res, delError);
    for (const name of categories.filter(Boolean)) {
      const catId = catByName[name];
      if (!catId) continue;
      const { error: relError } = await supabase.from('video_category_relations').upsert({ video_id: videoId, category_id: catId }, { onConflict: 'video_id,category_id' });
      if (relError) return handleDatabaseError(res, relError);
    }
  }
  if (difficultyLevel !== undefined) updateData.difficulty_level = Number(difficultyLevel);
  if (equivalenceGroup !== undefined) updateData.equivalence_group = equivalenceGroup;

  if (Object.keys(updateData).length === 0) {
    return res.status(400).json({ code: 'NO_CHANGES', message: 'Nenhum campo para atualizar.' });
  }

  updateData.updated_at = new Date().toISOString();

  const { data, error } = await supabase
    .from('videos')
    .update(updateData)
    .eq('id', videoId)
    .is('deleted_at', null)
    .select('id, title, description, media_type, content_text, youtube_url, duration_seconds, language, status, embeddable, difficulty_level, equivalence_group')
    .maybeSingle();

  if (error) return handleDatabaseError(res, error);
  if (!data) return res.status(404).json({ code: 'VIDEO_NOT_FOUND', message: 'Debate não encontrado.' });
  await audit(req, 'VIDEO_UPDATE', 'video', data.id, { title: data.title, status: data.status });
  res.json({ ok: true, item: toVideo(data) });
}));

app.post('/api/v1/admin/quizzes', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const videoId = typeof req.body?.videoId === 'string' ? req.body.videoId : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(videoId)) {
    return res.status(400).json({ code: 'INVALID_VIDEO', message: 'Selecione um debate válido.' });
  }

  const { questions, error: validationError } = normalizeManualQuizQuestions(req.body?.questions);
  if (validationError) {
    return res.status(400).json({ code: 'INVALID_QUIZ', message: validationError });
  }

  const { data: video, error: videoError } = await supabase
    .from('videos')
    .select('id')
    .eq('id', videoId)
    .is('deleted_at', null)
    .maybeSingle();
  if (videoError) return handleDatabaseError(res, videoError);
  if (!video) return res.status(404).json({ code: 'VIDEO_NOT_FOUND', message: 'Debate não encontrado.' });

  const { data, error } = await supabase.rpc('create_manual_quiz', {
    p_video_id: videoId,
    p_questions: questions.map((question) => ({
      statement: question.statement,
      explanation: question.explanation,
      category: question.category,
      difficulty: question.difficulty,
      evidence_excerpt: question.evidenceExcerpt,
      timestamp_seconds: question.timestampSeconds,
      options: question.options.map((text) => ({ text })),
      correct_option: question.correctOption,
    })),
  });
  if (error?.code === 'P0002') {
    return res.status(404).json({ code: 'VIDEO_NOT_FOUND', message: 'Debate não encontrado.' });
  }
  if (error?.code === '22023') {
    return res.status(400).json({ code: 'INVALID_QUIZ', message: 'Revise os campos e alternativas das questões.' });
  }
  if (error) return handleDatabaseError(res, error);

  const quiz = Array.isArray(data) ? data[0] : data;
  if (!quiz) {
    return res.status(500).json({ code: 'QUIZ_CREATE_FAILED', message: 'Não foi possível salvar o questionário.' });
  }

  await audit(req, 'QUIZ_CREATE', 'quiz', quiz.quiz_id, { videoId, version: quiz.version, questionCount: questions.length });
  res.status(201).json({
    item: {
      id: quiz.quiz_id,
      videoId,
      version: quiz.version,
      status: quiz.status,
      questionCount: questions.length,
    },
  });
}));

app.get('/api/v1/admin/quizzes', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const status = String(req.query.status || '');
  if (status && !['DRAFT', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'ARCHIVED'].includes(status)) {
    return res.status(400).json({ code: 'INVALID_STATUS', message: 'Filtro de status inválido.' });
  }
  let query = supabase
    .from('quizzes')
    .select('id, video_id, version, status, created_at, videos(title), questions(id)')
    .order('created_at', { ascending: false });
  if (status) query = query.eq('status', status);
  const { data, error } = await query;
  if (error) return handleDatabaseError(res, error);
  res.json({
    items: data.map((quiz) => ({
      id: quiz.id,
      videoId: quiz.video_id,
      videoTitle: quiz.videos?.title || 'Debate removido',
      version: quiz.version,
      status: quiz.status,
      questionCount: quiz.questions.length,
      createdAt: quiz.created_at,
    })),
  });
}));

// Gabarito e explicações só saem aqui, para revisão humana (rota restrita a ADMIN).
app.get('/api/v1/admin/quizzes/:id', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('quizzes')
    .select('id, version, status, videos(title), questions(id, statement, explanation, category, difficulty, evidence_excerpt, timestamp_seconds, created_at, question_options(id, content, position_hint), question_answer_keys(correct_option_id))')
    .eq('id', req.params.id)
    .maybeSingle();
  if (error) return handleDatabaseError(res, error);
  if (!data) return res.status(404).json({ code: 'QUIZ_NOT_FOUND', message: 'Questionário não encontrado.' });
  const questions = [...data.questions]
    .sort((left, right) => new Date(left.created_at) - new Date(right.created_at))
    .map((question) => {
      const key = [].concat(question.question_answer_keys || [])[0];
      return {
        id: question.id,
        statement: question.statement,
        explanation: question.explanation,
        category: question.category,
        difficulty: question.difficulty,
        evidenceExcerpt: question.evidence_excerpt,
        timestampSeconds: question.timestamp_seconds,
        options: [...question.question_options]
          .sort((left, right) => left.position_hint - right.position_hint)
          .map((option) => ({ id: option.id, text: option.content, isCorrect: option.id === key?.correct_option_id })),
      };
    });
  res.json({ item: { id: data.id, version: data.version, status: data.status, videoTitle: data.videos?.title, questions } });
}));

app.post('/api/v1/admin/quizzes/:id/approve', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('quizzes')
    .update({ status: 'APPROVED', approved_by: req.user.id, approved_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .eq('status', 'PENDING_REVIEW')
    .select('id, video_id, version, status, approved_by, approved_at')
    .maybeSingle();
  if (error) return handleDatabaseError(res, error);
  if (!data) return res.status(404).json({ code: 'QUIZ_NOT_FOUND', message: 'Questionário pendente não encontrado.' });
  await supabase.from('quiz_review_events').insert({ quiz_id: data.id, admin_id: req.user.id, action: 'APPROVE' });
  await audit(req, 'QUIZ_APPROVE', 'quiz', data.id, { version: data.version, videoId: data.video_id });
  res.json({ ok: true, item: data });
}));

app.post('/api/v1/admin/quizzes/:id/reject', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 500) {
    return res.status(400).json({ code: 'REASON_REQUIRED', message: 'Informe o motivo da reprovação (até 500 caracteres).' });
  }
  const { data, error } = await supabase
    .from('quizzes')
    .update({ status: 'REJECTED' })
    .eq('id', req.params.id)
    .eq('status', 'PENDING_REVIEW')
    .select('id, video_id, version, status')
    .maybeSingle();
  if (error) return handleDatabaseError(res, error);
  if (!data) return res.status(404).json({ code: 'QUIZ_NOT_FOUND', message: 'Questionário pendente não encontrado.' });
  await supabase.from('quiz_review_events').insert({ quiz_id: data.id, admin_id: req.user.id, action: 'REJECT', reason });
  await audit(req, 'QUIZ_REJECT', 'quiz', data.id, { version: data.version, reason });
  res.json({ ok: true, item: data });
}));

app.post('/api/v1/admin/ai-jobs/:id/retry', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('ai_jobs')
    .update({ status: 'QUEUED', step: 'QUEUED', error_message: null, locked_by: null, lease_expires_at: null, next_run_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .in('status', ['FAILED', 'CANCELLED'])
    .select('id')
    .maybeSingle();
  if (error) return handleDatabaseError(res, error);
  if (!data) return res.status(409).json({ code: 'JOB_NOT_RETRYABLE', message: 'Só é possível reprocessar jobs que falharam ou foram cancelados.' });
  await audit(req, 'AI_JOB_RETRY', 'ai_job', data.id);
  res.json({ ok: true });
}));

app.post('/api/v1/admin/ai-jobs/:id/cancel', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('ai_jobs')
    .update({ status: 'CANCELLED', finished_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .in('status', ['QUEUED', 'RUNNING'])
    .select('id')
    .maybeSingle();
  if (error) return handleDatabaseError(res, error);
  if (!data) return res.status(409).json({ code: 'JOB_NOT_CANCELLABLE', message: 'Só é possível cancelar jobs na fila ou em execução.' });
  await audit(req, 'AI_JOB_CANCEL', 'ai_job', data.id);
  res.json({ ok: true });
}));

app.get('/api/v1/admin/users', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, name, email, role, status, created_at')
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) return handleDatabaseError(res, error);
  res.json({ items: data.map((user) => ({ id: user.id, name: user.name, email: user.email, role: user.role, status: user.status, createdAt: user.created_at })) });
}));

app.patch('/api/v1/admin/users/:id', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const { status } = req.body || {};
  if (!['ACTIVE', 'SUSPENDED'].includes(status)) {
    return res.status(400).json({ code: 'INVALID_STATUS', message: 'Status inválido.' });
  }
  if (req.params.id === req.user.id) {
    return res.status(409).json({ code: 'SELF_CHANGE_BLOCKED', message: 'Você não pode alterar o status da própria conta.' });
  }
  const { data, error } = await supabase
    .from('profiles')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .eq('role', 'USER')
    .neq('status', 'DELETED')
    .select('id, email, status')
    .maybeSingle();
  if (error) return handleDatabaseError(res, error);
  if (!data) return res.status(404).json({ code: 'USER_NOT_FOUND', message: 'Usuário não encontrado ou não pode ser alterado.' });
  await audit(req, 'USER_STATUS_CHANGE', 'user', data.id, { email: data.email, status });
  res.json({ ok: true, item: data });
}));

app.get('/api/v1/admin/audit-logs', ensureAuth, ensureAdmin, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('audit_logs')
    .select('id, action, entity_type, entity_id, metadata, created_at, profiles(name)')
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) return handleDatabaseError(res, error);
  res.json({
    items: data.map((log) => ({
      id: log.id,
      action: log.action,
      entityType: log.entity_type,
      entityId: log.entity_id,
      metadata: log.metadata,
      actorName: log.profiles?.name || null,
      createdAt: log.created_at,
    })),
  });
}));

app.use('/api/v1/admin', createAdminContentRouter({
  supabase,
  asyncRoute,
  handleDatabaseError,
  ensureAuth,
  ensureAdmin,
  audit,
}));

app.use('/api/v1/admin', createAdminProfilesRouter({
  supabase,
  asyncRoute,
  handleDatabaseError,
  ensureAuth,
  ensureAdmin,
  audit,
}));

app.get('/admin', (req, res) => {
  res.sendFile(path.join(frontendBuildPath, 'index.html'));
});

app.use((req, res) => {
  res.sendFile(path.join(frontendBuildPath, 'index.html'));
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.type === 'entity.parse.failed') {
    console.warn(`JSON inválido na requisição ${req.method} ${req.path}.`);
    return res.status(400).json({
      code: 'INVALID_JSON',
      message: 'O corpo da requisição não contém JSON válido. Verifique aspas, chaves e o cabeçalho Content-Type: application/json.',
    });
  }
  const status = Number(error.statusCode || error.status);
  if (status >= 400 && status < 500) {
    console.warn(`Requisição inválida (${status}) em ${req.method} ${req.path}: ${error.message}`);
    return res.status(status).json({
      code: status === 413 ? 'REQUEST_TOO_LARGE' : 'INVALID_REQUEST',
      message: status === 413 ? 'O corpo da requisição excede o limite permitido.' : 'Requisição inválida.',
    });
  }
  console.error('Unhandled API error:', error.message);
  res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Erro interno do servidor.' });
});

app.listen(PORT, () => {
  console.log(`Plataforma de debates rodando em http://localhost:${PORT}`);
});





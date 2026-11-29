<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../lib/api';
import { clearSession, session } from '../lib/session';
import AppHeader from '../components/AppHeader.vue';

const router = useRouter();
const tab = ref('debates');
const loading = ref(false);
const error = ref('');
const notice = ref('');
const videos = ref([]);
const cycle = ref(null);
const attempt = ref(null);
const startingAttempt = ref(false);
const resultMessage = ref('');
const selectedAnswers = ref({});
const playerContainer = ref(null);
const playerError = ref('');

const currentVideo = computed(() => videos.value.find((video) => video.id === cycle.value?.videoId));
const isVideoStage = computed(() => ['INITIAL_VIDEO', 'FINAL_VIDEO'].includes(cycle.value?.state));
const isReadingStage = computed(() => ['INITIAL_READING', 'FINAL_READING'].includes(cycle.value?.state));
const videoStageKey = computed(() => isVideoStage.value && currentVideo.value?.youtubeId
  ? `${cycle.value.id}:${cycle.value.state}:${currentVideo.value.youtubeId}`
  : '');
let player;
let heartbeatTimer;
let lastVideoPosition = null;
let youtubeApiPromise;
let sendingVideoEvents = false;
const videoEventQueue = [];

function message(errorText = '', successText = '') {
  error.value = errorText;
  notice.value = successText;
}

async function loadDashboard() {
  loading.value = true;
  message();
  try {
    const videoResult = await api('/videos');
    videos.value = videoResult.items || [];
  } catch (requestError) {
    message(requestError.message);
  } finally {
    loading.value = false;
  }
}

async function startCycle(video) {
  message();
  try {
    const { item } = await api('/cycles', { method: 'POST', body: { videoId: video.id } });
    cycle.value = item;
    attempt.value = null;
    selectedAnswers.value = {};
    tab.value = 'debates';
    notice.value = `Ciclo ${item.cycleNumber} iniciado para “${video.title}”.`;
  } catch (requestError) {
    message(requestError.message);
  }
}

async function refreshCycle() {
  if (!cycle.value) return;
  try {
    const { item } = await api(`/cycles/${cycle.value.id}/refresh-stage`, { method: 'POST' });
    cycle.value = item;
    notice.value = item.state.endsWith('_QUIZ') ? 'Avaliação liberada.' : 'Etapa atualizada.';
    error.value = '';
  } catch (requestError) {
    message(requestError.message);
  }
}

function loadYoutubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (youtubeApiPromise) return youtubeApiPromise;

  youtubeApiPromise = new Promise((resolve, reject) => {
    const previousCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof previousCallback === 'function') previousCallback();
      resolve(window.YT);
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.onerror = () => reject(new Error('Não foi possível carregar o player do YouTube.'));
    document.head.appendChild(script);
  });
  return youtubeApiPromise;
}

function stopHeartbeat() {
  if (heartbeatTimer) window.clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  lastVideoPosition = null;
}

function sendVideoEvent(cycleId, event) {
  videoEventQueue.push({ cycleId, event });
  if (!sendingVideoEvents) void flushVideoEvents();
}

async function flushVideoEvents() {
  sendingVideoEvents = true;
  try {
    while (videoEventQueue.length) {
      const { cycleId, event } = videoEventQueue.shift();
      const { cycle: updated } = await api(`/cycles/${cycleId}/video-events`, {
        method: 'POST',
        body: { events: [event] },
      });
      if (cycle.value?.id === cycleId) {
        cycle.value = updated;
        if (event.type === 'ENDED') notice.value = 'Debate encerrado. Avaliação liberada.';
      }
    }
  } catch (requestError) {
    videoEventQueue.length = 0;
    message(requestError.message);
  } finally {
    sendingVideoEvents = false;
  }
}

function startHeartbeat(cycleId) {
  stopHeartbeat();
  lastVideoPosition = player.getCurrentTime();
  sendVideoEvent(cycleId, {
    type: 'PLAY',
    position: lastVideoPosition,
    playbackRate: player.getPlaybackRate(),
  });
  heartbeatTimer = window.setInterval(() => {
    if (!player || player.getPlayerState() !== window.YT.PlayerState.PLAYING) return;
    const position = player.getCurrentTime();
    const playbackRate = player.getPlaybackRate();
    const skippedAhead = lastVideoPosition !== null
      && (position < lastVideoPosition - 1 || position - lastVideoPosition > 12 * playbackRate + 2);
    sendVideoEvent(cycleId, {
      type: skippedAhead ? 'SEEK' : 'HEARTBEAT',
      position,
      playbackRate,
    });
    lastVideoPosition = position;
  }, 10000);
}

function destroyPlayer() {
  stopHeartbeat();
  if (player) player.destroy();
  player = null;
}

async function initializePlayer(cycleId, youtubeId) {
  destroyPlayer();
  playerError.value = '';
  await nextTick();
  if (!playerContainer.value) return;

  try {
    const youtube = await loadYoutubeApi();
    if (cycle.value?.id !== cycleId || !playerContainer.value) return;
    const playerTarget = document.createElement('div');
    playerTarget.id = `youtube-player-${cycleId}-${Date.now()}`;
    playerContainer.value.replaceChildren(playerTarget);
    player = new youtube.Player(playerTarget.id, {
      width: 640,
      height: 360,
      videoId: youtubeId,
      playerVars: { origin: window.location.origin, playsinline: 1, rel: 0 },
      events: {
        onReady(event) {
          const iframe = event.target.getIframe();
          iframe.style.width = '100%';
          iframe.style.height = '100%';
          iframe.style.display = 'block';
        },
        onStateChange(event) {
          if (event.data === youtube.PlayerState.PLAYING) {
            startHeartbeat(cycleId);
          } else if (event.data === youtube.PlayerState.PAUSED) {
            const position = player.getCurrentTime();
            stopHeartbeat();
            sendVideoEvent(cycleId, { type: 'PAUSE', position, playbackRate: player.getPlaybackRate() });
          } else if (event.data === youtube.PlayerState.ENDED) {
            const position = player.getCurrentTime();
            stopHeartbeat();
            sendVideoEvent(cycleId, { type: 'HEARTBEAT', position, playbackRate: player.getPlaybackRate() });
            sendVideoEvent(cycleId, { type: 'ENDED', position, playbackRate: player.getPlaybackRate() });
          }
        },
        onError(event) {
          playerError.value = `O YouTube não conseguiu carregar este vídeo (erro ${event.data}).`;
        },
      },
    });
  } catch (requestError) {
    playerError.value = requestError.message;
  }
}

async function confirmReading() {
  if (!cycle.value) return;
  try {
    const { cycle: updated } = await api(`/cycles/${cycle.value.id}/reading-events`, {
      method: 'POST',
      body: { percent: 100, completed: true },
    });
    cycle.value = updated;
    notice.value = 'Leitura confirmada. A avaliação inicial foi liberada.';
  } catch (requestError) {
    message(requestError.message);
  }
}

async function beginAttempt() {
  if (!cycle.value || startingAttempt.value || attempt.value) return;
  startingAttempt.value = true;
  const attemptType = cycle.value.state.startsWith('FINAL_') ? 'final' : 'initial';
  message();
  try {
    const { item } = await api(`/cycles/${cycle.value.id}/attempts`, {
      method: 'POST',
      body: { attemptType },
    });
    attempt.value = item;
    selectedAnswers.value = {};
    resultMessage.value = '';
  } catch (requestError) {
    message(requestError.message);
  } finally {
    startingAttempt.value = false;
  }
}

async function submitAttempt() {
  if (!attempt.value) return;
  const answers = attempt.value.questions
    .map((question) => ({
      questionId: question.id,
      selectedOptionId: selectedAnswers.value[question.id],
    }))
    .filter((answer) => answer.selectedOptionId);
  if (answers.length !== attempt.value.questions.length) {
    message('Responda a todas as questões antes de enviar.');
    return;
  }
  try {
    const result = await api(`/attempts/${attempt.value.id}/submit`, { method: 'POST', body: { answers } });
    resultMessage.value = `Resultado: ${result.score}% (${result.correct} de ${result.total}).`;
    attempt.value = null;
    await refreshCycle();
  } catch (requestError) {
    message(requestError.message);
  }
}

function logout() {
  clearSession();
  router.replace('/');
}

watch(videoStageKey, (key) => {
  if (!key) {
    destroyPlayer();
    return;
  }
  initializePlayer(cycle.value.id, currentVideo.value.youtubeId);
}, { flush: 'post' });

onMounted(loadDashboard);
onUnmounted(destroyPlayer);
</script>

<template>
  <div class="app-page">
    <AppHeader area="user" :user-name="session.user?.name" :user-role="session.user?.role" @logout="logout" />

    <div class="app-workspace">
      <aside class="surface h-fit p-3">
        <p class="px-3 py-2 text-[11px] font-bold tracking-[.16em] text-[#78877f]">ÁREA DO USUÁRIO</p>
        <nav class="grid gap-1">
          <button v-for="item in [['debates', 'Debates'], ['minicourse', 'Minicurso']]" :key="item[0]"
            class="rounded-lg px-3 py-2.5 text-left text-sm font-semibold transition"
            :class="tab === item[0] ? 'bg-[#eaf2ed] text-[#235d46]' : 'text-[#53645a] hover:bg-[#f4f7f4]'"
            @click="tab = item[0]">{{ item[1] }}</button>
          <RouterLink to="/app/relatorio" class="rounded-lg px-3 py-2.5 text-left text-sm font-semibold text-[#53645a] hover:bg-[#f4f7f4]">Relatório</RouterLink>
        </nav>
        <div class="mt-5 border-t border-[#e8ede9] px-3 pt-4 text-xs leading-5 text-[#78877f]">Aprender a ouvir, analisar evidências e formar conclusões próprias.</div>
      </aside>

      <main class="min-w-0">
        <div v-if="error" class="notice error mb-5" role="alert">{{ error }}</div>
        <div v-if="notice" class="notice success mb-5" role="status">{{ notice }}</div>
        <div v-if="loading" class="surface p-8 text-sm text-[#64756c]">Carregando sua área de aprendizagem…</div>

        <template v-else>
          <section v-if="tab === 'debates'">
            <div class="mb-6">
              <p class="text-xs font-bold tracking-[.18em] text-[#34745b]">APRENDIZAGEM</p>
              <h1 class="mt-2 font-serif text-4xl">Debates</h1>
              <p class="mt-2 text-[#64756c]">Explore os debates publicados e acompanhe seu ciclo de análise.</p>
            </div>
            <div v-if="!videos.length" class="surface p-7 text-sm text-[#64756c]">Ainda não há debates publicados.</div>
            <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              <article v-for="video in videos" :key="video.id" class="surface flex flex-col p-5">
                <p class="text-xs font-semibold uppercase tracking-wide text-[#34745b]">{{ video.categories?.join(' · ') || 'Debate' }}</p>
                <h2 class="mt-2 text-lg font-bold">{{ video.title }}</h2>
                <p class="mt-2 flex-1 text-sm leading-6 text-[#64756c]">{{ video.description || 'Sem descrição disponível.' }}</p>
                <button class="primary-button mt-5 w-full" @click="startCycle(video)">Iniciar ou continuar ciclo</button>
              </article>
            </div>

            <section class="surface mt-7 p-5 sm:p-7">
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div><p class="text-xs font-bold tracking-[.16em] text-[#34745b]">ACOMPANHAMENTO</p><h2 class="mt-1 font-serif text-2xl">Meu ciclo</h2></div>
                <span v-if="cycle" class="rounded-full bg-[#edf4ef] px-3 py-1 text-xs font-semibold text-[#235d46]">{{ cycle.status }} · {{ cycle.state }}</span>
              </div>
              <p v-if="!cycle" class="mt-4 text-sm text-[#64756c]">Selecione um debate para iniciar um ciclo.</p>
              <div v-else class="mt-4 grid gap-4">
                <div class="rounded-xl bg-[#f7f9f7] p-4">
                  <p class="font-semibold">{{ currentVideo?.title || 'Debate selecionado' }} · Ciclo {{ cycle.cycleNumber }}</p>
                  <p class="mt-1 text-sm text-[#64756c]">Etapa atual: {{ cycle.state }}</p>
                  <div class="mt-4 flex flex-wrap gap-2">
                    <button class="secondary-button text-sm" @click="refreshCycle">Atualizar etapa</button>
                    <button v-if="cycle.state.endsWith('_QUIZ')" class="primary-button text-sm"
                      :disabled="startingAttempt" @click="beginAttempt">
                      {{ startingAttempt ? 'Abrindo avaliação…' : `Iniciar avaliação ${cycle.state.startsWith('FINAL_') ? 'final' : 'inicial'}` }}
                    </button>
                    <RouterLink v-if="cycle.state === 'LEARNING'" to="/app/curso" class="primary-button text-sm">Continuar minicurso</RouterLink>
                  </div>
                </div>
                <div v-if="isVideoStage && currentVideo?.youtubeId" ref="playerContainer" class="aspect-video w-full overflow-hidden rounded-xl bg-black"></div>
                <div v-if="isReadingStage && currentVideo?.contentText" class="rounded-xl bg-[#f7f9f7] p-5 text-sm leading-6 text-[#46564d] debate-content">
                  <div v-html="currentVideo.contentText"></div>
                </div>
                <p v-if="playerError" class="notice error" role="alert">{{ playerError }}</p>
                <p v-if="cycle.state === 'INITIAL_VIDEO'" class="text-sm text-[#64756c]">Assista ao debate se desejar. Clique em “Atualizar etapa” quando quiser iniciar o questionário inicial.</p>
                <p v-if="cycle.state === 'FINAL_VIDEO'" class="text-sm text-[#64756c]">Reassista ao mesmo debate se desejar. Clique em “Atualizar etapa” quando quiser iniciar o questionário final.</p>
                <p v-if="isReadingStage" class="text-sm text-[#64756c]">Leia o debate e clique em “Confirmo que li” para iniciar o questionário.</p>
                <button v-if="isReadingStage" class="primary-button text-sm" @click="confirmReading">Confirmo que li o debate</button>
                <p v-if="cycle.state === 'LEARNING'" class="text-sm text-[#64756c]">Conclua o minicurso uma única vez para liberar a segunda exibição deste debate e dos próximos ciclos.</p>
                <p v-if="resultMessage" class="notice success">{{ resultMessage }}</p>
                <form v-if="attempt" class="grid gap-4" @submit.prevent="submitAttempt">
                  <fieldset v-for="(question, index) in attempt.questions" :key="question.id" class="surface bg-[#fbfcfb] p-4">
                    <legend class="px-1 text-xs font-semibold text-[#78877f]">Questão {{ index + 1 }}</legend>
                    <p class="mb-3 font-semibold">{{ question.statement }}</p>
                    <label v-for="option in question.options" :key="option.id" class="mb-2 flex cursor-pointer items-start gap-3 text-sm text-[#46564d]">
                      <input v-model="selectedAnswers[question.id]" class="mt-1 accent-[#235d46]" type="radio" :name="`question-${question.id}`" :value="option.id" />
                      <span>{{ option.text }}</span>
                    </label>
                  </fieldset>
                  <button class="primary-button justify-self-start" type="submit">Enviar respostas</button>
                </form>
              </div>
            </section>
          </section>

          <section v-else>
            <header class="mb-6">
              <p class="text-xs font-bold tracking-[.18em] text-[#34745b]">TRILHA DE APRENDIZAGEM</p>
              <h1 class="mt-2 font-serif text-4xl">Minicurso</h1>
              <p class="mt-2 max-w-2xl text-[#64756c]">Aprenda a identificar falácias, analisar estratégias de persuasão e verificar informações com cuidado.</p>
            </header>
            <article class="app-course-promo">
              <div class="app-course-promo-main">
                <p class="app-course-promo-label">ARGUMENTA · PENSAMENTO CRÍTICO</p>
                <h2>Leia os argumentos além das palavras.</h2>
                <p>Uma trilha interativa, com exemplos e exercícios para praticar no seu ritmo. Sem videoaulas: o aprendizado acontece no próprio minicurso.</p>
                <RouterLink to="/app/curso" class="app-course-cta">Acessar minicurso <span aria-hidden="true">→</span></RouterLink>
              </div>
              <div class="app-course-promo-points">
                <div><span>01</span><p><strong>Entenda</strong> a estrutura dos argumentos e o papel das evidências.</p></div>
                <div><span>02</span><p><strong>Pratique</strong> com exercícios comentados e exemplos fictícios.</p></div>
                <div><span>03</span><p><strong>Aplique</strong> seus critérios na análise de debates.</p></div>
              </div>
            </article>
            <p class="mt-4 text-xs leading-5 text-[#78877f]">O minicurso é obrigatório uma única vez por usuário. Após a conclusão, o acesso às etapas finais dos ciclos fica liberado.</p>
          </section>
        </template>
      </main>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../lib/api';
import { clearSession, session } from '../lib/session';
import AppHeader from '../components/AppHeader.vue';

const router = useRouter();
const items = ref([]);
const loading = ref(true);
const error = ref('');

const averageInitial = computed(() => average('initial'));
const averageFinal = computed(() => average('final'));
const averageDifference = computed(() => average('difference'));

function average(key) {
  if (!items.value.length) return null;
  return Math.round(items.value.reduce((sum, item) =>
    sum + (key === 'difference' ? item.difference : item[key].score), 0) / items.value.length);
}

function percentage(value) {
  return `${value > 0 ? '+' : ''}${value} p.p.`;
}

function date(value) {
  return value ? new Date(value).toLocaleDateString('pt-BR') : '—';
}

function dimLabel(dim) {
  const labels = {
    CAPACIDADE_CRITICA: 'Capacidade crítica',
    ANALISE_DISCURSO: 'Análise de discurso',
    CONHECIMENTO_TECNICO: 'Conhecimento técnico',
  };
  return labels[dim] || dim;
}

async function loadReport() {
  loading.value = true;
  error.value = '';
  try {
    const result = await api('/reports/me');
    items.value = result.items || [];
  } catch (requestError) {
    error.value = requestError.message;
  } finally {
    loading.value = false;
  }
}

function logout() {
  clearSession();
  router.replace('/');
}

onMounted(loadReport);
</script>

<template>
  <div class="app-page">
    <AppHeader area="user" :user-name="session.user?.name" :user-role="session.user?.role" @logout="logout" />
    <main class="app-content">
      <header class="mb-7">
        <p class="text-xs font-bold tracking-[.18em] text-[#34745b]">ACOMPANHAMENTO</p>
        <h1 class="mt-2 font-serif text-4xl">Relatório de desempenho</h1>
        <p class="mt-2 max-w-3xl text-[#64756c]">Compare sua avaliação inicial e final em cada ciclo concluído. A variação é apresentada em pontos percentuais.</p>
      </header>

      <div v-if="error" class="notice error mb-5" role="alert">{{ error }}</div>
      <div v-if="loading" class="surface p-8 text-sm text-[#64756c]">Carregando seus relatórios…</div>

      <template v-else>
        <section class="mb-5 grid gap-3 sm:grid-cols-4">
          <article class="surface p-5"><p class="text-sm text-[#64756c]">Ciclos comparados</p><strong class="mt-2 block text-3xl">{{ items.length }}</strong></article>
          <article class="surface p-5"><p class="text-sm text-[#64756c]">Média inicial</p><strong class="mt-2 block text-3xl">{{ averageInitial == null ? '—' : `${averageInitial}%` }}</strong></article>
          <article class="surface p-5"><p class="text-sm text-[#64756c]">Média final</p><strong class="mt-2 block text-3xl">{{ averageFinal == null ? '—' : `${averageFinal}%` }}</strong></article>
          <article class="surface p-5"><p class="text-sm text-[#64756c]">Variação média</p><strong class="mt-2 block text-3xl">{{ averageDifference == null ? '—' : percentage(averageDifference) }}</strong></article>
        </section>

        <section class="grid gap-4">
          <article v-for="item in items" :key="item.cycleId" class="surface p-5 sm:p-6">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 class="text-lg font-bold">{{ item.videoTitle }}</h2>
                <p class="mt-1 text-sm text-[#64756c]">Ciclo {{ item.cycleNumber }} · Concluído em {{ date(item.final.submittedAt) }}</p>
              </div>
              <span class="rounded-full px-3 py-1 text-sm font-semibold"
                :class="item.difference >= 0 ? 'bg-[#edf4ef] text-[#235d46]' : 'bg-[#f8e9e7] text-[#9c3d35]'">
                {{ percentage(item.difference) }}
              </span>
            </div>
            <div class="mt-5 grid gap-3 sm:grid-cols-2">
              <div class="rounded-xl bg-[#f7f9f7] p-4">
                <p class="text-sm text-[#64756c]">Questionário inicial · {{ date(item.initial.submittedAt) }}</p>
                <strong class="mt-1 block text-3xl">{{ item.initial.score }}%</strong>
              </div>
              <div class="rounded-xl bg-[#f7f9f7] p-4">
                <p class="text-sm text-[#64756c]">Questionário final · {{ date(item.final.submittedAt) }}</p>
                <strong class="mt-1 block text-3xl">{{ item.final.score }}%</strong>
              </div>
            </div>
            <div v-if="item.byDimension && Object.keys(item.byDimension).length" class="mt-4 grid gap-2 sm:grid-cols-3">
              <div v-for="(gain, dim) in item.byDimension" :key="dim" class="rounded-xl bg-[#f7f9f7] p-3 text-center">
                <p class="text-xs text-[#64756c]">{{ dimLabel(dim) }}</p>
                <strong class="mt-1 block text-xl" :class="gain >= 0 ? 'text-[#235d46]' : 'text-[#9c3d35]'">{{ gain > 0 ? '+' : '' }}{{ gain }} p.p.</strong>
              </div>
            </div>
          </article>
          <p v-if="!items.length" class="surface p-6 text-sm text-[#64756c]">
            Seus relatórios aparecerão depois que você concluir os dois questionários de um ciclo.
            <RouterLink to="/app" class="font-semibold text-[#235d46] underline">Escolher um debate</RouterLink>
          </p>
        </section>
      </template>
    </main>
  </div>
</template>

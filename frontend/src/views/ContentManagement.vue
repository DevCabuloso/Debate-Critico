<script setup>
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { Editor, EditorContent } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import { TextStyle } from '@tiptap/extension-text-style';
import Color from '@tiptap/extension-color';
import Underline from '@tiptap/extension-underline';
import { api } from '../lib/api';
import { clearSession, session } from '../lib/session';
import AppHeader from '../components/AppHeader.vue';

const router = useRouter();
const tab = ref('debate');
const loading = ref(false);
const error = ref('');
const notice = ref('');
const videos = ref([]);
const editingId = ref(null);
const debate = reactive({ title: '', mediaType: 'VIDEO', youtubeUrl: '', contentText: '', duration: 1200, categories: '', description: '', rightsBasis: '' });
const FontSize = TextStyle.extend({
  name: 'fontSize',
  addAttributes() {
    return {
      fontSize: {
        default: null,
        parseHTML: element => element.style.fontSize || null,
        renderHTML: attributes => {
          if (!attributes.fontSize) return {};
          return { style: `font-size: ${attributes.fontSize}` };
        },
      },
    };
  },
  addCommands() {
    return {
      setFontSize: (size) => ({ chain }) => chain().setMark('textStyle', { fontSize: size }).run(),
      unsetFontSize: () => ({ chain }) => chain().setMark('textStyle', { fontSize: null }).run(),
    };
  },
});

const editor = new Editor({
  content: '',
  extensions: [StarterKit, TextStyle, FontSize, Color, Underline],
  onUpdate: ({ editor }) => { debate.contentText = editor.getHTML(); },
});

function fail(message) { error.value = message; notice.value = ''; }
function succeed(message) { notice.value = message; error.value = ''; }

async function loadAll() {
  loading.value = true;
  try {
    const videoResult = await api('/admin/videos');
    videos.value = videoResult.items || [];
  } catch (requestError) {
    fail(requestError.message);
  } finally {
    loading.value = false;
  }
}

async function saveDebate() {
  try {
    const body = {
      title: debate.title.trim(),
      mediaType: debate.mediaType,
      categories: debate.categories.split(',').map((category) => category.trim()).filter(Boolean),
      description: debate.description.trim(),
      rightsBasis: debate.rightsBasis.trim(),
      language: 'pt-BR',
    };
    if (debate.mediaType === 'TEXT') {
      body.contentText = debate.contentText.trim();
    } else {
      body.youtubeUrl = debate.youtubeUrl.trim();
      body.duration = Number(debate.duration);
    }
    const path = editingId.value ? `/admin/videos/${editingId.value}` : '/admin/videos';
    await api(path, { method: editingId.value ? 'PATCH' : 'POST', body });
    Object.assign(debate, { title: '', mediaType: 'VIDEO', youtubeUrl: '', contentText: '', duration: 1200, categories: '', description: '', rightsBasis: '' });
    editingId.value = null;
    succeed(editingId.value ? 'Debate atualizado com sucesso.' : 'Debate salvo como rascunho. Publique após preparar o questionário aprovado.');
    await loadAll();
  } catch (requestError) { fail(requestError.message); }
}

async function editDebate(video) {
  debate.title = video.title || '';
  debate.mediaType = video.mediaType || 'VIDEO';
  debate.youtubeUrl = video.youtubeUrl || '';
  debate.contentText = video.contentText || '';
  debate.duration = video.duration || 1200;
  debate.categories = (video.categories || []).join(', ');
  debate.description = video.description || '';
  debate.rightsBasis = video.rightsBasis || '';
  editingId.value = video.id;
  tab.value = 'debate';
  // Atualizar o editor TipTap com o conteúdo do debate
  if (debate.mediaType === 'TEXT' && debate.contentText) {
    editor.commands.setContent(debate.contentText);
  } else {
    editor.commands.setContent('');
  }
}

async function changeStatus(path, title, status) {
  try {
    await api(path, { method: 'PATCH', body: { status } });
    succeed(`${title}: ${status === 'PUBLISHED' ? 'publicado' : 'arquivado'}.`);
    await loadAll();
  } catch (requestError) { fail(requestError.message); }
}

function logout() {
  clearSession();
  router.replace('/');
}

onMounted(loadAll);
</script>

<template>
  <div class="app-page">
    <AppHeader area="admin" :user-name="session.user?.name" @logout="logout" />
    <main class="app-content">
      <p class="text-xs font-bold tracking-[.18em] text-[#34745b]">GESTÃO DE DEBATES</p>
      <h1 class="mt-2 font-serif text-4xl">Debates</h1>
      <p class="mt-2 max-w-2xl text-sm leading-6 text-[#64756c]">Cadastre e organize os vídeos de debate. Eles ficam como rascunho até serem publicados.</p>
      <div v-if="error" class="notice error mt-5">{{ error }}</div>
      <div v-if="notice" class="notice success mt-5">{{ notice }}</div>

      <div class="mt-6 flex flex-wrap gap-2 border-b border-[#dfe7e1] pb-3">
        <button v-for="item in [['debate', 'Cadastrar debate'], ['library', 'Debates cadastrados']]" :key="item[0]"
          class="rounded-lg px-4 py-2 text-sm font-semibold"
          :class="tab === item[0] ? 'bg-[#235d46] text-white' : 'text-[#53645a] hover:bg-white'"
          @click="tab = item[0]">{{ item[1] }}</button>
      </div>

      <div v-if="loading" class="surface mt-5 p-7 text-sm text-[#64756c]">Carregando conteúdo…</div>
      <template v-else>
        <form v-if="tab === 'debate'" class="surface mt-5 grid gap-5 p-5 sm:p-7" @submit.prevent="saveDebate">
          <div><h2 class="font-serif text-2xl">Novo debate</h2><p class="mt-1 text-sm text-[#64756c]">Escolha o tipo de debate: vídeo do YouTube ou texto escrito.</p></div>
          <div class="grid gap-4 sm:grid-cols-2">
            <label class="field-label">Tipo de debate
              <select v-model="debate.mediaType" class="field">
                <option value="VIDEO">Vídeo (YouTube)</option>
                <option value="TEXT">Texto escrito</option>
              </select>
            </label>
            <label class="field-label">Título<input v-model="debate.title" class="field" maxlength="200" required /></label>
            <template v-if="debate.mediaType === 'VIDEO'">
              <label class="field-label">URL do YouTube<input v-model="debate.youtubeUrl" class="field" type="url" placeholder="https://www.youtube.com/watch?v=…" required /></label>
              <label class="field-label">Duração em segundos<input v-model.number="debate.duration" class="field" type="number" min="1" required /></label>
            </template>
            <template v-else>
              <label class="field-label sm:col-span-2">Conteúdo do debate (texto)
                <div class="tiptap-toolbar">
                  <button type="button" :class="{ active: editor.isActive('bold') }" @click="editor.chain().focus().toggleBold().run()">B</button>
                  <button type="button" :class="{ active: editor.isActive('italic') }" @click="editor.chain().focus().toggleItalic().run()">I</button>
                  <button type="button" :class="{ active: editor.isActive('underline') }" @click="editor.chain().focus().toggleUnderline().run()">U</button>
                  <input type="color" @input="editor.chain().focus().setColor($event.target.value).run()" value="#20272b" title="Cor do texto" />
                  <button type="button" :class="{ active: editor.isActive('heading', { level: 2 }) }" @click="editor.chain().focus().toggleHeading({ level: 2 }).run()">H2</button>
                  <button type="button" :class="{ active: editor.isActive('bulletList') }" @click="editor.chain().focus().toggleBulletList().run()">• Lista</button>
                  <button type="button" :class="{ active: editor.isActive('orderedList') }" @click="editor.chain().focus().toggleOrderedList().run()">1. Lista</button>
                  <button type="button" :class="{ active: editor.isActive('blockquote') }" @click="editor.chain().focus().toggleBlockquote().run()">Citação</button>
                  <select @change="editor.chain().focus().setFontSize($event.target.value).run()">
                    <option value="">Tamanho da fonte</option>
                    <option value="12px">Pequeno (12px)</option>
                    <option value="14px">Normal (14px)</option>
                    <option value="18px">Médio (18px)</option>
                    <option value="24px">Grande (24px)</option>
                    <option value="32px">Muito grande (32px)</option>
                  </select>
                </div>
                <div class="tiptap-editor field">
                  <EditorContent :editor="editor" />
                </div>
              </label>
            </template>
            <label class="field-label">Categorias <span class="font-normal text-[#78877f]">Separadas por vírgula</span><input v-model="debate.categories" class="field" placeholder="política, economia" /></label>
            <label class="field-label sm:col-span-2">Descrição<textarea v-model="debate.description" class="field" rows="3"></textarea></label>
            <label class="field-label sm:col-span-2">Base de direitos / autorização<input v-model="debate.rightsBasis" class="field" maxlength="1000" placeholder="Ex.: licença ou autorização do titular" required /></label>
          </div>
          <div><button class="secondary-button text-sm" v-if="editingId" @click="editingId = null; tab = 'library'">Voltar à lista</button><button class="primary-button" type="submit">{{ editingId ? 'Atualizar debate' : 'Salvar como rascunho' }}</button></div>
        </form>

        <section v-else class="mt-5 grid gap-7">
          <div class="surface p-5 sm:p-7">
            <div class="mb-4 flex flex-wrap items-end justify-between gap-3"><div><h2 class="font-serif text-2xl">Debates</h2><p class="mt-1 text-sm text-[#64756c]">Vídeos vinculados ao YouTube.</p></div><button class="secondary-button text-sm" @click="loadAll">Atualizar</button></div>
            <div class="grid gap-3">
              <article v-for="video in videos" :key="video.id" class="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[#f7f9f7] p-4">
                <div><h3 class="font-semibold">{{ video.title }}</h3><p class="mt-1 text-xs text-[#64756c]">{{ video.categories?.join(', ') || 'Sem categoria' }} · {{ video.status }}</p></div>
                <div class="flex gap-2"><button v-if="video.status !== 'PUBLISHED'" class="secondary-button text-xs" @click="changeStatus(`/admin/videos/${video.id}`, video.title, 'PUBLISHED')">Publicar</button><button v-if="video.status !== 'ARCHIVED'" class="secondary-button text-xs" @click="changeStatus(`/admin/videos/${video.id}`, video.title, 'ARCHIVED')">Arquivar</button><button class="secondary-button text-xs" @click="editDebate(video)">Editar</button></div>
              </article>
              <p v-if="!videos.length" class="text-sm text-[#64756c]">Nenhum debate cadastrado.</p>
            </div>
          </div>
        </section>
      </template>
    </main>
  </div>
</template>

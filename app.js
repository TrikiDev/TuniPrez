const $ = (id) => document.getElementById(id);

// Tout le contenu venant de TMDB ou de la saisie passe par textContent, jamais par innerHTML.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((child) => child != null));
  return node;
}

const TYPES = { movie: 'Film', tv: 'Série' };
const extrasByTitle = new Map(); // taille et liens saisis, conservés tant que la page reste ouverte
let query = '';
let page = 1;
let current = null;
let request = null;

/* ---------- Appels à la fonction Netlify ---------- */

async function api(path) {
  request?.abort(); // seule la dernière demande compte
  request = new AbortController();
  const { signal } = request;
  let res;
  let data;
  try {
    res = await fetch(path, { signal });
    data = await res.json();
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error('Connexion impossible. Vérifiez votre réseau puis réessayez.');
  }
  if (!res.ok) throw new Error(data.error);
  return data;
}

function setStatus(text, isError = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', isError);
}

function show(id) {
  for (const panel of ['result', 'matches', 'presentation']) $(panel).hidden = panel !== id;
}

async function run(loadingText, task) {
  setStatus(loadingText);
  try {
    await task();
  } catch (error) {
    if (error.name !== 'AbortError') setStatus(error.message, true);
  }
}

/* ---------- Recherche ---------- */

function searchMovie() {
  const name = $('movie').value.trim();
  if (!name) {
    setStatus('Veuillez saisir le nom d’un film ou d’une série.', true);
    $('movie').focus();
    return;
  }
  run('Recherche en cours…', async () => {
    const data = await api(`/api/search?q=${encodeURIComponent(name)}`);
    query = name;
    $('matches-list').replaceChildren();
    addMatches(data);
    if (!$('matches-list').children.length && $('more').hidden) {
      show('result');
      setStatus(`Aucun film ni série trouvé pour « ${name} ». Vérifiez l’orthographe ou essayez le titre original.`, true);
      return;
    }
    show('matches');
    setStatus('');
  });
}

function loadMore() {
  run('Chargement…', async () => {
    const data = await api(`/api/search?q=${encodeURIComponent(query)}&page=${page + 1}`);
    addMatches(data);
    setStatus('');
  });
}

function addMatches(data) {
  page = data.page;
  $('more').hidden = data.page >= data.totalPages;
  $('matches-list').append(...data.results.map((item) => {
    const card = el('button', { type: 'button', className: 'card' },
      poster(item.poster, ''),
      el('span', { className: 'text' }, item.title,
        el('small', { textContent: [TYPES[item.type], item.year].filter(Boolean).join(' • ') })));
    card.addEventListener('click', () => openTitle(item.type, item.id));
    return el('li', {}, card);
  }));
}

function poster(src, alt) {
  return src
    ? el('img', { className: 'poster', src, alt, loading: 'lazy' })
    : el('span', { className: 'poster', textContent: 'Affiche indisponible' });
}

/* ---------- Fiche ---------- */

function openTitle(type, id) {
  run('Préparation de la présentation…', async () => {
    current = await api(`/api/title/${type}/${id}`);
    const key = `${type}/${id}`;
    if (!extrasByTitle.has(key)) extrasByTitle.set(key, { size: '', links: [{ label: '', url: '' }] });
    current.extras = extrasByTitle.get(key);
    renderExtras();
    renderSheet();
    show('presentation');
    setStatus('');
    $('copy-status').textContent = '';
    $('presentation').scrollIntoView({ block: 'start' });
    $('sheet').querySelector('h2').focus({ preventScroll: true });
  });
}

function formatRuntime(minutes) {
  if (!minutes) return null;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours} h ${String(rest).padStart(2, '0')}` : `${hours} h`;
}

function formatDuration(item) {
  const runtime = formatRuntime(item.runtime);
  if (item.type === 'movie') return runtime;
  const plural = (count, word) => (count ? `${count} ${word}${count > 1 ? 's' : ''}` : null);
  return [
    plural(item.seasons, 'saison'),
    plural(item.episodes, 'épisode'),
    runtime && `${runtime} par épisode`,
  ].filter(Boolean).join(', ') || null;
}

function formatRating(item) {
  if (item.rating == null) return 'Pas encore noté';
  const note = item.rating.toLocaleString('fr-FR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return `${note}/10 (${item.votes.toLocaleString('fr-FR')} vote${item.votes > 1 ? 's' : ''})`;
}

/** Les informations de la fiche, partagées par l'affichage et le texte copié. */
function facts(item) {
  const unknown = 'Non renseigné';
  const cast = item.cast.map((p) => (p.character ? `${p.name} (${p.character})` : p.name)).join(', ');
  return [
    ['🎭', 'Genre', item.genres.join(', ') || unknown],
    ['⭐', 'Note', formatRating(item)],
    ['⏱️', 'Durée', formatDuration(item) || unknown],
    ['🌍', 'Langue originale', item.language || unknown],
    ['🎥', item.type === 'movie' ? 'Réalisation' : 'Création', item.directors.join(', ') || unknown],
    ['👥', 'Distribution', cast || unknown],
    item.extras.size.trim() && ['📦', 'Taille du fichier', item.extras.size.trim()],
  ].filter(Boolean);
}

const heading = (item) => (item.year ? `${item.title} (${item.year})` : item.title);
const synopsisTitle = (item) => (item.synopsis.language === 'en' ? 'Synopsis (en anglais, version française indisponible)' : 'Synopsis');
const synopsisText = (item) => item.synopsis.text || 'Aucun synopsis disponible.';

/** Renvoie une adresse http(s) normalisée, ou null si la saisie n'en est pas une. */
function parseLink(value) {
  const text = value.trim();
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`);
    const valid = ['http:', 'https:'].includes(url.protocol) && url.hostname.includes('.') && !url.username;
    return valid ? url.href : null;
  } catch {
    return null;
  }
}

function validLinks(item) {
  return item.extras.links
    .map(({ label, url }) => ({ label: label.trim() || 'Télécharger', url: parseLink(url) }))
    .filter((link) => link.url);
}

function renderSheet() {
  const item = current;
  const links = validLinks(item);
  $('sheet').replaceChildren(el('article', { className: 'sheet' },
    poster(item.poster, `Affiche de ${item.title}`),
    el('div', {},
      el('h2', { textContent: heading(item), tabIndex: -1 }),
      item.originalTitle && el('p', { className: 'original', textContent: `Titre original : ${item.originalTitle}` }) || null,
      el('dl', { className: 'facts' }, ...facts(item).flatMap(([, label, value]) => [
        el('dt', { textContent: label }),
        el('dd', { textContent: value }),
      ])),
      el('h3', { textContent: synopsisTitle(item) }),
      el('p', { textContent: synopsisText(item), lang: item.synopsis.language || 'fr' }),
      links.length ? el('h3', { textContent: 'Téléchargement' }) : null,
      links.length ? el('ul', { className: 'links' }, ...links.map((link) => el('li', {},
        el('a', { href: link.url, target: '_blank', rel: 'noopener noreferrer nofollow', textContent: link.label })))) : null)));
}

/* ---------- Taille et liens saisis ---------- */

function renderExtras() {
  $('size').value = current.extras.size;
  $('linkrows').replaceChildren(...current.extras.links.map(linkRow));
}

function linkRow(link) {
  const extras = current.extras;
  const error = el('p', { className: 'message error', hidden: true, textContent: 'Adresse invalide : elle doit ressembler à https://exemple.com/fichier' });
  const label = el('input', { type: 'text', maxLength: 60, value: link.label, autocomplete: 'off', placeholder: 'Ex. : HD 1080p' });
  const url = el('input', { type: 'text', inputMode: 'url', maxLength: 2000, value: link.url, autocomplete: 'off', placeholder: 'https://…' });
  const remove = el('button', { type: 'button', className: 'secondary', textContent: 'Retirer' });
  const check = () => {
    const invalid = Boolean(url.value.trim()) && !parseLink(url.value);
    error.hidden = !invalid;
    url.setAttribute('aria-invalid', invalid);
  };
  label.addEventListener('input', () => { link.label = label.value; renderSheet(); });
  url.addEventListener('input', () => {
    link.url = url.value;
    if (!error.hidden) check();
    renderSheet();
  });
  url.addEventListener('change', check);
  remove.addEventListener('click', () => {
    extras.links.splice(extras.links.indexOf(link), 1);
    row.remove();
    renderSheet();
    $('addlink').focus();
  });
  const row = el('div', { className: 'linkrow' },
    el('label', {}, 'Nom du lien', label),
    el('label', {}, 'Adresse du lien', url),
    remove, error);
  check();
  return row;
}

/* ---------- Copie ---------- */

function presentationText(item) {
  const links = validLinks(item);
  return [
    `🎬 ${heading(item)}`,
    item.originalTitle && `Titre original : ${item.originalTitle}`,
    '',
    ...facts(item).map(([icon, label, value]) => `${icon} ${label} : ${value}`),
    '',
    `📖 ${synopsisTitle(item)} :`,
    synopsisText(item),
    ...(links.length ? ['', '🔗 Téléchargement :', ...links.map((link) => `- ${link.label} : ${link.url}`)] : []),
    ...(item.poster ? ['', `🖼️ Affiche : ${item.poster}`] : []),
  ].filter((line) => typeof line === 'string').join('\n');
}

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Anciens navigateurs, ou accès au presse-papiers refusé.
    const area = el('textarea', { value: text, readOnly: true });
    area.style.cssText = 'position:fixed;top:0;opacity:0';
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  }
}

async function copyPresentation() {
  const copied = await writeClipboard(presentationText(current));
  $('copy').focus({ preventScroll: true });
  $('copy-status').classList.toggle('error', !copied);
  $('copy-status').textContent = copied ? 'Présentation copiée.' : 'La copie a été refusée par le navigateur.';
  clearTimeout(copyPresentation.timer);
  copyPresentation.timer = setTimeout(() => { $('copy-status').textContent = ''; }, 4000);
}

$('search').addEventListener('submit', (event) => { event.preventDefault(); searchMovie(); });
$('more').addEventListener('click', loadMore);
$('back').addEventListener('click', () => { request?.abort(); setStatus(''); show('matches'); });
$('copy').addEventListener('click', copyPresentation);
$('size').addEventListener('input', () => { current.extras.size = $('size').value; renderSheet(); });
$('addlink').addEventListener('click', () => {
  const link = { label: '', url: '' };
  current.extras.links.push(link);
  const row = linkRow(link);
  $('linkrows').append(row);
  row.querySelector('input').focus();
});

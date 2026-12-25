// Proxy sécurisé vers TMDB : le jeton reste côté serveur et n'est jamais renvoyé au navigateur.
//   GET /api/search?q=dune&page=1   -> films et séries correspondant au titre
//   GET /api/title/movie/438631     -> fiche complète d'un film
//   GET /api/title/tv/1396          -> fiche complète d'une série

declare const Netlify: { env: { get(name: string): string | undefined } }

const TMDB_API = 'https://api.themoviedb.org/3'
const TMDB_IMAGES = 'https://image.tmdb.org/t/p'
const MAX_CAST = 10

class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

async function tmdb(path: string, params: Record<string, string>): Promise<any> {
  const token = Netlify.env.get('TMDB_READ_ACCESS_TOKEN')?.trim()
  if (!token) {
    console.error('TMDB_READ_ACCESS_TOKEN is not set')
    throw new ApiError(503, 'Le service de recherche n’est pas encore configuré.')
  }

  let res: Response
  try {
    res = await fetch(`${TMDB_API}${path}?${new URLSearchParams({ language: 'fr-FR', ...params })}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    if (res.ok) return await res.json()
  } catch (error) {
    console.error('TMDB request failed:', (error as Error).name)
    throw new ApiError(504, 'TMDB ne répond pas. Réessayez dans un instant.')
  }

  console.error(`TMDB answered ${res.status} for ${path}`)
  if (res.status === 404) throw new ApiError(404, 'Ce titre est introuvable.')
  if (res.status === 429) throw new ApiError(429, 'Trop de recherches en peu de temps. Réessayez dans un instant.')
  if (res.status === 401) throw new ApiError(502, 'TMDB a refusé l’accès : le jeton configuré n’est pas valide.')
  throw new ApiError(502, 'TMDB est momentanément indisponible. Réessayez dans un instant.')
}

const image = (path: string | null | undefined, size: string) => (path ? `${TMDB_IMAGES}/${size}${path}` : null)
const year = (date: string | undefined) => date?.slice(0, 4) || null

function languageName(code: string | undefined): string | null {
  if (!code) return null
  if (code === 'xx') return 'Sans dialogue'
  // TMDB utilise « cn » pour le cantonais, qui n'est pas un code ISO.
  const iso = code === 'cn' ? 'yue' : code
  try {
    const name = new Intl.DisplayNames(['fr'], { type: 'language' }).of(iso) ?? code
    return name.charAt(0).toUpperCase() + name.slice(1)
  } catch {
    return code
  }
}

/** Minuscules, sans accents ni ponctuation : « L'été » devient « l ete ». */
const normalize = (text: string) =>
  ` ${text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `

async function search(url: URL) {
  const q = (url.searchParams.get('q') ?? '').trim()
  if (!q) throw new ApiError(400, 'Veuillez saisir le nom d’un film ou d’une série.')
  if (q.length > 150) throw new ApiError(400, 'Ce titre est trop long.')
  const page = Number(url.searchParams.get('page') ?? 1)
  if (!Number.isInteger(page) || page < 1 || page > 500) throw new ApiError(400, 'Page invalide.')

  // Deux recherches plutôt que /search/multi, dont les pages sont surtout remplies de personnes.
  const params = { query: q, page: String(page), include_adult: 'false' }
  const [movies, series] = await Promise.all([tmdb('/search/movie', params), tmdb('/search/tv', params)])
  // TMDB rapproche par exemple « dune » de « d'une » : les titres contenant vraiment la recherche passent devant.
  const wanted = normalize(q)
  const tag = (type: string) => (item: any) => ({
    ...item,
    type,
    matches: [item.title, item.name, item.original_title, item.original_name].some(
      (title) => title && normalize(title).includes(wanted),
    ),
  })
  return {
    page,
    totalPages: Math.min(Math.max(movies.total_pages, series.total_pages), 500),
    results: [...movies.results.map(tag('movie')), ...series.results.map(tag('tv'))]
      .sort((a, b) => Number(b.matches) - Number(a.matches) || b.popularity - a.popularity)
      .map((item) => ({
        type: item.type,
        id: item.id,
        title: item.title || item.name,
        year: year(item.release_date || item.first_air_date),
        poster: image(item.poster_path, 'w185'),
      })),
  }
}

/** Synopsis français, sinon anglais (signalé comme tel) quand TMDB n'a pas de version française. */
function synopsis(data: any): { text: string | null; language: 'fr' | 'en' | null } {
  if (data.overview) return { text: data.overview, language: 'fr' }
  for (const language of ['fr', 'en'] as const) {
    const match = (data.translations?.translations ?? []).find(
      (t: any) => t.iso_639_1 === language && t.data?.overview,
    )
    if (match) return { text: match.data.overview, language }
  }
  return { text: null, language: null }
}

async function details(type: string, id: string) {
  const isMovie = type === 'movie'
  const creditsKey = isMovie ? 'credits' : 'aggregate_credits'
  const data = await tmdb(`/${type}/${id}`, { append_to_response: `${creditsKey},translations` })
  const credits = data[creditsKey] ?? {}
  const title = data.title || data.name
  const originalTitle = data.original_title || data.original_name

  return {
    type,
    id: data.id,
    title,
    originalTitle: originalTitle !== title ? originalTitle : null,
    year: year(data.release_date || data.first_air_date),
    poster: image(data.poster_path, 'w500'),
    synopsis: synopsis(data),
    genres: (data.genres ?? []).map((g: any) => g.name),
    rating: data.vote_count ? data.vote_average : null,
    votes: data.vote_count ?? 0,
    // Minutes : durée du film, ou d'un épisode pour une série.
    runtime: (isMovie ? data.runtime : data.episode_run_time?.[0] || data.last_episode_to_air?.runtime) || null,
    seasons: data.number_of_seasons ?? null,
    episodes: data.number_of_episodes ?? null,
    language: languageName(data.original_language),
    directors: isMovie
      ? (credits.crew ?? []).filter((p: any) => p.job === 'Director').map((p: any) => p.name)
      : (data.created_by ?? []).map((p: any) => p.name),
    cast: (credits.cast ?? []).slice(0, MAX_CAST).map((p: any) => ({
      name: p.name,
      character: p.character || p.roles?.[0]?.character || null,
    })),
  }
}

export default async (req: Request, context: { params: Record<string, string> }) => {
  // Même Netlify-Vary sur toutes les réponses : la clé de cache ne dépend que de ces deux paramètres.
  const headers = { 'Netlify-Vary': 'query=q|page' }
  try {
    const url = new URL(req.url)
    let body: unknown
    if (url.pathname === '/api/search') {
      body = await search(url)
    } else {
      const { type = '', id = '' } = context.params
      if (!['movie', 'tv'].includes(type) || !/^\d{1,9}$/.test(id)) throw new ApiError(404, 'Ce titre est introuvable.')
      body = await details(type, id)
    }
    return Response.json(body, {
      headers: { ...headers, 'Netlify-CDN-Cache-Control': 'public, durable, max-age=3600, stale-while-revalidate=86400' },
    })
  } catch (error) {
    const known = error instanceof ApiError
    if (!known) console.error('Unexpected error:', error)
    return Response.json(
      { error: known ? error.message : 'Une erreur est survenue. Réessayez dans un instant.' },
      { status: known ? error.status : 500, headers: { ...headers, 'Cache-Control': 'no-store' } },
    )
  }
}

export const config = {
  path: ['/api/search', '/api/title/:type/:id'],
  method: 'GET',
}

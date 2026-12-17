# InsyteAI — AI-Powered Educational Platform

InsyteAI is an AI-powered educational platform for three roles — **admins**, **teachers**, and **students** — built on Next.js 16 (App Router) and Supabase. It provides AI content generation, a real-time AI study tutor (text and Gemini Live voice), live classes with an AI co-teacher agent (LiveKit), interactive code/visualization sandboxes, and an embeddable tutor widget with API-key based billing.

## Technology Stack

| Layer | Technology |
|---|---|
| Framework | Next.js 16 (App Router), React 19, TypeScript (strict) |
| Styling/UI | Tailwind CSS 3, shadcn/ui (vendored in `src/components/ui`), Radix, lucide-react |
| Database & Auth | Supabase (Postgres + Auth + RLS); schema in `supabase/migrations/` |
| AI | Google Gemini (`@google/genai`, primary — incl. Gemini Live voice), OpenAI SDK (fallback provider) |
| Live classes | LiveKit (rooms, tokens, webhooks) + agent worker in `agents/live-class-agent` |
| Payments | Stripe (credit purchases via webhook) |
| Charts/3D/Editor | Recharts, three.js, Monaco editor |
| Package manager | **pnpm** (workspace: root, `agents/live-class-agent`, `packages/shared`) |
| Lint & tests | ESLint 9 flat config (`pnpm lint`), Vitest (`pnpm test`), SQL tests (`pnpm test:sql`) |

## Architecture

```
Browser ─► src/proxy.ts            Next.js 16 middleware (renamed from middleware.ts):
           │                       security headers, CORS, rate limiting, API authn,
           │                       role-gated page redirects, /api/admin role gate
           ▼
   src/app/**                      pages + ~200 API route handlers (App Router)
           ▼
   src/lib/**                      auth, supabase clients, credits, api-key auth,
           │                       AI providers, zod validation
           ▼
   Supabase Postgres (RLS)         supabase/migrations/*.sql is the source of truth
   Stripe · LiveKit · Gemini       external services

agents/live-class-agent/           separate pnpm workspace package: LiveKit agent that
                                   joins live-class rooms as a Gemini Live co-teacher
packages/shared/                   @insyteai/shared: tutor prompt, live-class and
                                   visual-status code shared by the app and the agent
```

Key behaviors worth knowing:
- **Auth**: Supabase Auth sessions for users; `isk_*` API keys (`embed_api_keys` table) for embedded widget consumers. `src/lib/auth-middleware.ts` maps API paths to required auth modes; unknown API paths default to session auth.
- **Credits**: 1 credit = 1 minute of AI session. Balance lives on `users.credits`; all mutations go through atomic SQL functions (`deduct_user_credits` / `add_user_credits`, migration 0032) that write the `credit_transactions` ledger in the same transaction.
- **Embeds**: `/embed/[id]` pages are intentionally embeddable anywhere (`frame-ancestors *`); embed API routes authenticate via API key, with per-key domain whitelists and hourly/daily rate limits.
- **Sandbox**: AI-generated interactive components render inside an opaque-origin iframe (`sandbox="allow-scripts"`, no `allow-same-origin`) — see `src/components/lessons/ReactRenderer.tsx`.

## Getting Started

```bash
pnpm install
cp .env.example .env.local   # fill in values (see comments in .env.example)
pnpm dev                     # http://localhost:3000
```

Supabase setup: create a project, then apply everything in `supabase/migrations/` in order (Supabase SQL editor or `supabase db push`).

Optional: `pnpm seed` creates demo users, grades, timetables, and assessments (requires service-role key in env).

### Portals
- Admin: `/admin/dashboard` — user/assessment/timetable management, analytics
- Teacher: `/teachers/dashboard` — lesson management, AI content generation
- Student: `/students/...` — lessons, practice, AI tutor (`/learn/[id]` for live sessions)
- Demo embed: `/demo` (requires `NEXT_PUBLIC_DEMO_EMBED_API_KEY`)

## Development

```bash
pnpm dev             # dev server (builds the lesson runtime CSS first)
pnpm lint            # eslint . (flat config in eslint.config.mjs)
pnpm typecheck       # tsc --noEmit
pnpm test            # vitest run (unit tests live in src/**/__tests__)
pnpm test:sql        # node --test SQL tests for billing, RLS and school scoping
pnpm build           # production build
pnpm worker:content  # background worker for lesson content jobs
```

ESLint uses a flat config (`eslint.config.mjs`) built on `eslint-config-next`; empty catches and `console.log` are errors, while older debt (`any`, unused vars, React Compiler hook rules) is reported as warnings.

CI (GitHub Actions, `.github/workflows/ci.yml`) runs lint, typecheck, Vitest and the SQL tests on pushes to `main`/`development` and on PRs; the production build job is advisory until build-time env handling is finalized.

### Live-class agent worker

The agent in `agents/live-class-agent` is deployed separately to LiveKit Cloud, from the **repo root** so the build can see `packages/shared` (the root `Dockerfile` and `.dockerignore` are for this agent only; Vercel ignores them):

```bash
lk agent config      # once: links this folder to your LiveKit Cloud agent (writes livekit.toml)
lk agent deploy      # build and roll out a new version
lk agent update-secrets --secrets "LIVE_CLASS_APP_BASE_URL=https://insyte.vercel.app" --secrets "LIVE_CLASS_AGENT_SECRET=..."
```

Locally: `pnpm --filter live-class-agent dev`. See `docs/live-class-spike.md`. It calls back into the app via `/api/live-classes/agent/*` routes authenticated with `LIVE_CLASS_AGENT_SECRET`.

## Deployment

Target is serverless (e.g. Vercel): `pnpm build` / `pnpm start`. Strict rate limits, Stripe webhook idempotency, and API-key rate limiting are backed by Postgres tables (migration 0032) so they hold across serverless instances. Set all variables from `.env.example` in your hosting environment.

## License

MIT

# CBP Bridge v2 — Code-to-Cloud (Android + Desktop)

Upgraded version of **ChatGPT / Gemini Code-to-Cloud Bridge** built to grow huge projects safely (`1,000 → 5,000 → 30,000+` lines) **without ever accidentally shrinking or overwriting detailed files**.

## What’s New in v2
- **Real `+/-` Line Diff Preview (`src/lib/fileManager/diffPreview.ts` + `src/components/DiffPreviewPanel.tsx`)**
  - Shows exact **+added / -removed / net line growth** before you approve any push.
  - Expandable per-file unified diff with green `+` / red `-` highlights and line numbers.
  - **1-tap Copy Diff** button (works on Android Chrome/Edge and desktop).
- **Shrink-Protection Guard**
  - Automatically flags **WARN** when a `REPLACE` removes **30%+** of an existing file.
  - Automatically flags **CRITICAL SHRINK** when a `REPLACE` removes **50%+** of an existing file (so a short quick-fix never silently wipes out detailed code).
- **Atomic Multi-Patch Engine (`src/lib/fileManager/multiPatch.ts`)**
  - Apply multiple `<<<CBP_MATCH_START>>> ... <<<CBP_REPLACE_END>>>` segments safely inside a single file (rolls back untouched if any segment fails).
- **Hook-Marker `APPEND`**
  - If a file contains `/* __CBP_INSERT__ */`, `APPEND` inserts the new code right before the marker and preserves it for future pastes.
- **1-Tap Copyable Error Diagnostics (`src/lib/cbp/v2Diagnostics.ts`)**
  - Android-friendly error formatting without leaking tokens.
- **Android PWA Ready (`public/manifest.json` + `index.html`)**
  - Open your deployed URL on Android Chrome/Edge → menu → **Add to Home screen** to use it like a native app.

## Supported CBP Operations
| Operation | Purpose | Safety Check |
|---|---|---|
| `CREATE` | Create a brand-new file | Blocks if file already exists |
| `PATCH` | Replace exact matched block(s) inside an existing file | Blocks if missing or ambiguous |
| `APPEND` | Insert before `/* __CBP_INSERT__ */` or append to EOF | Blocks if file missing |
| `REPLACE` | Replace full file content | **Shrink Protection** warns on 30%+ / 50%+ line drop |
| `DELETE` | Remove an unused file | Blocks if missing |

## Deploy to a New GitHub Repo (Different GitHub Connect)
1. Create a **new public GitHub repository** (e.g., `cbp-bridge-v2`).
2. Extract this ZIP and upload all files to the repository root (`main` branch).
3. Install dependencies and build locally or via GitHub Actions:
   ```bash
   npm install
   npm run test
   npm run build
   ```
4. **GitHub App (separate account):**
   - Create a new GitHub App under your target GitHub account.
   - Grant **Contents: Read & Write**, **Metadata: Read-only**.
   - Install it on the repositories you want this bridge to manage.
5. **Cloudflare Worker backend (`worker/`):**
   - Copy `.dev.vars.example` → `.dev.vars` (never commit secrets).
   - Set your new GitHub App ID, private key, and allowed origins via `wrangler secret put`.
   - Deploy with `npx wrangler deploy`.
6. **Frontend (GitHub Pages or Cloudflare Pages):**
   - Set `VITE_API_BASE_URL` to your new Worker URL (see `.env.example`).
   - Enable GitHub Pages or deploy `dist/` to Cloudflare Pages.
7. **Android Install:**
   - Open the live HTTPS URL in Chrome or Edge on Android → tap **⋮** → **Add to Home screen**.

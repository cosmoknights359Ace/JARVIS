# J.A.R.V.I.S. — Local-First Personal AI Desktop Workstation

**v1.0 Release — Obsidian & Orange Edition**

> **Just A Rather Very Intelligent System** — A private, local-first AI desktop workstation powered by **[Ollama](https://ollama.com)**, featuring a **Cinematic Auto-Auth Boot Screen**, engine-reactive animated HUD, **Qwen 3 / 3.5** smart routing with **Think: On/Off** reasoning, offline **KaTeX** math rendering, **Relevance-Gated Memory Bank**, hardware-aware **VRAM Tiering & Portable Swap Guard**, **Xslide** PowerPoint studio, and **Xconvert** universal local file conversion.

<!-- Tip: Replace this with your actual screenshot or demo GIF once uploaded to GitHub -->
<!-- ![J.A.R.V.I.S. Desktop UI](assets/jarvis_preview.png) -->

---

## Table of Contents
- [Core Features](#core-features)
- [Prerequisites](#prerequisites)
- [Installation Guide](#installation-guide)
- [Running as a Native Desktop App (Windows)](#running-as-a-native-desktop-app-windows)
- [Feature Walkthrough](#feature-walkthrough)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [Troubleshooting](#troubleshooting)
- [Tech Stack](#tech-stack)
- [License & Creator Attribution](#license--creator-attribution)

---

## Core Features

### Local-First Desktop Architecture
- **Cinematic Auto-Auth Boot Screen:** Launches into a reactive boot sequence while verifying local system telemetry and Ollama connectivity.
- **Native Desktop Shell (`pywebview`) & Windows System Tray (`pystray`):** Runs as a standalone **Obsidian & Orange** desktop application with minimize-to-tray on close (`Show / Hide JARVIS` + `Quit JARVIS` full subprocess teardown) and a silent desktop shortcut (`Launch_JARVIS.vbs` → `J.A.R.V.I.S.lnk`) with zero console window flash.
- **100% Offline Primary Engine:** Connects directly to your local Ollama server (`http://localhost:11434`) with zero API keys required. Optional Gemini Cloud fallback activates only when Ollama is offline and `GEMINI_API_KEY` is configured.
- **Hardware-Aware VRAM Tiering & Portable Swap Guard:** Automatically detects GPU VRAM and system RAM (e.g., *Entry GPU · 4GB VRAM*) to badge models as `Optimal`, `Heavy`, or `Too Heavy`, scale context windows safely, and auto-unload the prior model (`keep_alive: 0`) on `< 8 GB` systems when switching between chat, vision, coding, and Xslide models.
- **In-App Model Manager:** Pull recommended or custom Ollama tags with live progress bars, inspect hardware-fit badges, and delete unused models directly inside the app without a terminal.

### Assistant — Streaming Chat, Thinking, Math & Smart Routing
- **Engine-Reactive Animated HUD Core:** Concentric rotating SVG HUD reflecting live engine state (`Offline` standby, `Online` cyan glow, and `Thinking` accelerated spin).
- **Qwen 3 / 3.5 Smart Auto-Routing & Low-Temperature Coding:**
  - `qwen3.5:2b` — Fast general chat & native multimodal vision analysis
  - `qwen3:4b` — Deeper 100%-GPU reasoning & structured Xslide decks
  - `qwen2.5-coder:3b` / `qwen2.5-coder:7b` — Sticky, low-temperature (`<= 0.2`) coding & debugging threads with anti-loop sampling
- **Think: On/Off Toggle & Collapsible Thought Process:** Toggle deep reasoning directly from the composer; internal reasoning streams cleanly into a collapsible **Thought Process** accordion above the final response, with safeguards against thinking-token starvation.
- **Offline KaTeX Math Rendering:** Locally bundled **KaTeX** renders inline (`$...$`, `\(...\)`) and display (`$$...$$`, `\[...\]`) equations with zero CDN dependency, currency-safe parsing, and horizontally scrollable dark-theme math blocks.
- **Relevance-Gated Memory Bank & Commands:** Store personal facts (`remember key=value`, `recall key`, `forget key`, plus 1-click **Clear All**) injected only when relevant to your active prompt so unrelated queries never suffer prompt bleed, alongside instant commands (`/status`, `/calc`, `/code`, `/clear`, `/export`).
- **Real-Time Streaming, Voice & Telemetry:** SSE token streaming with Stop, Edit, Regenerate, Retry (Fast / No-Think), Copy, speech synthesis/dictation (STT/TTS), probe latency (`ms`), TTFT, and throughput (`tok/s`).

### Xslide — Local PowerPoint (`.pptx`) Studio
- Generates structured 16:9 presentations (`5`–`12` slides) with multiple layouts (*Title Hero*, *Split + Image*, *Bullets*, *Two Column*, *Key Metric*, *Native Table*, *Key Takeaway*) and presenter **Speaker Notes**.
- **4 Visual Theme Presets** (*Obsidian & Orange*, *Editorial Ivory*, *Slate Executive*, *Emerald Tech*) with live 16:9 preview editing and 1-click `.pptx` export.
- **Consent-Gated Web Images:** Outbound image search is locked off by default (enforced in UI and server HTTP 403 guard). When approved, browse and embed royalty-free visuals from Wikimedia Commons & Openverse.

### Xconvert — Universal Local File Converter
- Local disk-to-disk batch conversion with **zero upload or file-size limits**:
  - **Documents:** `.docx`, `.pdf`, `.md`, `.html`, `.txt`
  - **Images:** `.png`, `.jpg`, `.webp`, `.ico` (with automatic `RGBA → RGB` handling)
  - **Data:** `.csv`, `.xlsx`, `.json`, `.yaml`
  - **Media & Archives:** `.mp4` → `.mp3` / `.gif` (via headless `ffmpeg`), `.zip` / `.7z`
- Includes batch **Set All To...** format selection, custom output folder picker, missing-engine detection hints, and 1-click **Open in Explorer**.

---

## Prerequisites

| Requirement | Minimum | Recommended |
| :--- | :--- | :--- |
| **Operating System** | Windows 10/11, macOS 13+, or Linux | Windows 11 (64-bit) |
| **Node.js** | v20.0+ | v20 LTS / v22 LTS |
| **Python** | 3.10+ (for Desktop Shell & Xconvert) | 3.11+ |
| **Ollama** | Latest release | Latest release |
| **RAM / VRAM** | 8 GB RAM (`qwen3.5:2b`) | 16 GB RAM + 4–8 GB VRAM (`qwen3.5:2b`, `qwen3:4b`, `qwen2.5-coder:3b` / `7b`) |
| **Disk Space** | ~4 GB free | ~12 GB free (for multiple local models) |

---

## Installation Guide

### 1. Install Ollama
Download and install Ollama from [ollama.com/download](https://ollama.com/download) (or on Linux: `curl -fsSL https://ollama.com/install.sh | sh`).

Verify installation:
```bash
ollama --version
```

### 2. Pull Recommended Qwen 3 / 3.5 Local Models
Pull the recommended v1.0 lineup (or install them later inside the app via **Manage Models**):

```bash
# Fast general assistant & native vision analysis (~2.7 GB)
ollama pull qwen3.5:2b

# Deeper 100%-GPU reasoning & structured Xslide presentations (~2.5 GB)
ollama pull qwen3:4b

# Sticky low-temperature coding (pick 3B for 4 GB VRAM or 7B for 8 GB+ VRAM)
ollama pull qwen2.5-coder:3b
# ollama pull qwen2.5-coder:7b
```

Make sure the Ollama service is running (`ollama serve` if not auto-started by the Ollama tray app).

### 3. Clone & Install Dependencies

```bash
# Clone the repository
git clone https://github.com/cosmoknight/JARVIS.git
cd JARVIS

# Install Node.js frontend & server dependencies
npm install
```

*(Optional — for Native Desktop Shell, System Tray, and Xconvert engines)*:
```bash
# Core desktop window & Windows system tray
pip install pywebview pystray Pillow

# Optional Xconvert document, data, archive, and media engines
pip install img2pdf PyMuPDF python-docx pdf2docx pandas openpyxl PyYAML imageio-ffmpeg py7zr markdown
```

### 4. Optional Cloud Fallback (`.env`)
J.A.R.V.I.S. runs **100% locally with Ollama** and requires no API keys. To enable automatic Gemini Cloud fallback when Ollama is stopped:

```bash
cp .env.example .env
```

Set your key in `.env`:
```env
GEMINI_API_KEY=your_api_key_here
```

### 5. Start in Web Mode (Any OS)

```bash
# Development mode (Express + Vite middleware on port 3000)
npm run dev

# Production build & start
npm run build
npm start
```

Open `http://localhost:3000` in your browser.

---

## Running as a Native Desktop App (Windows)

### Launch Directly via `pywebview`
Build the frontend once (optional—`jarvis_gui.py` auto-selects `dist/` or Vite dev mode) and start the native desktop window:

```bash
npm run build
python jarvis_gui.py
```

Useful launcher flags:
- `python jarvis_gui.py --prod` — run compiled `dist/` build (auto-builds if missing)
- `python jarvis_gui.py --dev` — force Vite dev middleware mode
- `python jarvis_gui.py --debug` — enable WebView DevTools

### System Tray & Minimize-to-Tray
When `pystray` and `Pillow` are installed:
- Clicking the window **`X`** button hides J.A.R.V.I.S. silently to the Windows System Tray instead of killing the local backend.
- Right-click (or double-click) the tray icon to **Show / Hide JARVIS** (`restore()` + `show()` to bring the window reliably to the foreground) or **Quit JARVIS** (which stops the tray icon, cleanly terminates the local Node.js subprocess tree, and closes the window).

### One-Click Silent Windows Desktop Shortcut
Create a console-free Desktop shortcut (**J.A.R.V.I.S.** / `J.A.R.V.I.S.lnk`) backed by `Launch_JARVIS.vbs`:

```bash
python create_shortcut.py
```

Double-clicking **J.A.R.V.I.S.** on your Desktop runs `Launch_JARVIS.vbs` (`WScript.Shell.Run ..., 0, False` via `pythonw.exe`) with **zero flashing black terminal window**.

---

## Feature Walkthrough

### Assistant (Chat, Thinking, Math & Model Manager)
- **Welcome HUD & Starter Prompts:** On a fresh session, the animated HUD core mirrors live engine status (`Offline`, `Online`, `Thinking`) above four one-click starter prompt chips (*Debug & Fix Code*, *Explain Simply*, *Quick Script*, *Use My Memory*).
- **Think Toggle & Collapsible Thought Process:** Enable **Think** for complex reasoning or math (`qwen3.5:2b`, `qwen3:4b`); inspect step-by-step reasoning inside the **Thought Process** accordion or keep **Think: Off** for snappy daily responses.
- **In-App Model Manager:** Open **Manage Models** from the sidebar or model selector dropdown to view installed models, install recommended hardware-badged models with a live progress bar, pull any custom Ollama tag, or remove unused models.
- **Relevance-Gated Memory Bank & Instant Commands:**
  - `remember company=Acme Labs` / `recall company` / `forget company` / `show memory` (plus **Clear All** in Memory Bank)
  - `/status` — live provider status, probe latency, and model route
  - `/calc (256 * 16) + 1024` — instant local calculation
  - `/code <prompt>` — force low-temperature coding route
  - `/clear` or `/export` — clear screen or export conversation as `.md`

### Xslide (Local PowerPoint Studio)
1. Open the **`Xslide`** tab in the top navigation bar.
2. Enter a topic, slide count (`5`–`12`), tone, optional context notes, and choose one of the **4 Visual Theme Presets**.
3. Click **Generate Deck** to draft structured slides, native tables, and presenter **Speaker Notes**.
4. *(Optional)* Approve **Allow Web Images** to browse and embed royalty-free Wikimedia Commons / Openverse visuals per slide.
5. Fine-tune slides on the live 16:9 canvas and click **Export `.pptx`**.

### Xconvert (Universal Local File Converter)
1. Open the **`Xconvert`** tab in the top navigation bar.
2. Drop or pick local files (or folders) across documents, images, spreadsheets/data, media, and archives.
3. Select per-file target formats or use **Set All To...**, pick a custom output folder if desired, and click **Convert All**.
4. Click **Open in Explorer** to jump straight to the converted files on disk.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Enter` | Send message in Assistant |
| `Shift + Enter` | Insert newline in composer |
| `↑` / `↓` | Cycle previous prompt history |
| `Ctrl / Cmd + K` | Open Commands & Guide modal |
| `Ctrl / Cmd + L` | Clear active conversation view |
| `Ctrl / Cmd + E` | Export active conversation as Markdown (`.md`) |
| `Ctrl / Cmd + M` | Toggle TTS voice synthesis mute |
| `Esc` | Close active modal / drawer |

---

## Troubleshooting

- **Ollama shows as Offline**
  - Click **Retry Connection** on the in-app recovery banner or **Probe** in Engine Diagnostics, and verify Ollama is running at `http://localhost:11434/api/tags` (or start it with `ollama serve`).
  - If Ollama runs on another port or LAN host, update **Ollama Host URL** in **Settings**.
- **First reply feels slow**
  - Ollama loads model weights into RAM/VRAM on the first turn. J.A.R.V.I.S. automatically pre-warms your model and sends `keep_alive: 30m` (configurable in **Settings**) so follow-up turns stay fast. On `< 8 GB` VRAM systems, the Portable VRAM Swap Guard unloads the previous model before loading a new one so weights do not spill to slow system RAM.
- **Model not found**
  - Open **Manage Models** inside J.A.R.V.I.S. (or run `ollama list` / `ollama pull qwen3.5:2b`) to install the missing tag.
- **Xconvert reports a missing engine**
  - Xconvert detects available Python libraries automatically and shows the exact `pip install ...` command for any optional format engine (such as `PyMuPDF`, `pdf2docx`, or `imageio-ffmpeg`).
- **Build fails with `[COPYRIGHT INTEGRITY CHECK FAILED]`**
  - Run `npm run verify:copyright` to see which attribution file (`LICENSE`, `NOTICE`, `src/services/attribution.ts`, `server.ts`, or agent policy files) was altered. Original creator attribution must remain intact per the license.

---

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite 6, Tailwind CSS v4, offline **KaTeX**, Lucide Icons, Orbitron / Outfit / Plus Jakarta Sans / JetBrains Mono
- **Backend:** Node.js, Express 5 (`tsx`)
- **Native Desktop & Local Converters:** Python 3, `pywebview`, `pystray`, `Pillow`, `xconvert_engine.py`, `Launch_JARVIS.vbs`
- **Local AI & Optional Cloud:** Ollama REST API (`/api/chat`, `/api/tags`, `/api/show`, `/api/pull`, `/api/delete`), `@google/genai` (optional server-side fallback)
- **Presentation & Archive Engines:** `jszip`, `pptxgenjs`

---

## License & Creator Attribution

**MIT License — with Mandatory Creator Attribution.**

Copyright (c) 2026 **cosmoknight** (`J.A.R.V.I.S (c) 2026 cosmoknight` · Seal `ceff726d5d41618b`).

You are free to use, study, modify, and redistribute this software, provided the original creator credit **"J.A.R.V.I.S — (c) 2026 cosmoknight"** is retained in the software, its documentation (`LICENSE` and `NOTICE`), and any redistributed or derivative copies. Removing, obscuring, or bypassing creator attribution is not permitted.

See [LICENSE](LICENSE) and [NOTICE](NOTICE) for full terms.

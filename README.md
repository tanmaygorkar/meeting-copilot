# Meeting Copilot

A desktop meeting assistant. Add your resume and any documents, start a meeting, and the popup listens and shows answers you can say in your own words. The popup is hidden from screen sharing.

```
Teams / Zoom / Meet audio ──> speech to text ──> "is this a question?" ──> resume + documents ──> answer in the popup
```

## Download

Get it from the **[download page](https://tanmaygorkar.github.io/meeting-copilot/)**, or directly from the [latest release](https://github.com/tanmaygorkar/meeting-copilot/releases/latest):

| Computer | File |
|---|---|
| Windows 10 or 11 | [Meeting-Copilot-Setup.exe](https://github.com/tanmaygorkar/meeting-copilot/releases/latest/download/Meeting-Copilot-Setup.exe) |
| Windows, no install | [Meeting-Copilot-Portable.exe](https://github.com/tanmaygorkar/meeting-copilot/releases/latest/download/Meeting-Copilot-Portable.exe) |
| Mac with Apple Silicon (M1 and newer) | [Meeting-Copilot-Mac-arm64.dmg](https://github.com/tanmaygorkar/meeting-copilot/releases/latest/download/Meeting-Copilot-Mac-arm64.dmg) |
| Mac with Intel | [Meeting-Copilot-Mac-x64.dmg](https://github.com/tanmaygorkar/meeting-copilot/releases/latest/download/Meeting-Copilot-Mac-x64.dmg) |

The apps are not code-signed yet. On Windows click **More info**, then **Run anyway**. On Mac open **System Settings > Privacy & Security** and click **Open Anyway**.

## What it does

* **Add resume.** Questions about your experience are answered only from your resume, and every answer is pitched at your level (junior, mid-level, senior or lead, or worked out from the resume automatically). If the resume does not cover something, the answer says so instead of inventing it.
* **Add document.** Specs, agendas, notes, proposals, prototypes. Word (.docx), PDF, Markdown, text and HTML. Headings and tables are understood. A file with the same name replaces the older version.
* **Real time listening.** Hears what comes through your speakers or headphones (and your microphone if you turn it on), and answers questions on its own.
* **Typed questions.** Ask anything yourself in the popup.
* **Screenshot button.** Captures your screen and answers what is on it (a question in a document, a diagram, a table, code). Type in the box first to say what you need.
* **Hidden from screen share.** The popup and the main window are excluded from screen capture, recordings and screenshots.
* **Meeting notes.** When you end a meeting, every question, answer and the transcript are saved as a Markdown file.

## The popup

```
[MC] [headphones] Listening                  [eye] [transparency] [click-through] [hide] [End]
[camera] [ Listening to system audio...                              ] [clear] [send]
[<- 1 / 3 ->] [ Type a question manually...                           ] [clear] [send]
Answer: the direct answer, up to 3 points, and where it came from (Resume, a document section, Screenshot or General knowledge)
```

* **Headphones** (green while listening): click to pause or resume.
* **Top bar** shows what was heard since the last answer. Send answers it now, and you can edit the text first. Clear empties it.
* **Camera** takes a screenshot and answers what is on screen.
* **Arrows** move between earlier answers.
* **Eye** collapses the popup into a small floating button. Click the button to bring it back.

| Shortcut | What it does |
|---|---|
| `Ctrl+Alt+A` | Answer what was just heard |
| `Ctrl+Alt+S` | Screenshot and answer |
| `Ctrl+Alt+K` | Type a question |
| `Ctrl+Alt+L` | Pause or resume listening |
| `Ctrl+Alt+G` | Collapse or expand the popup |
| `Ctrl+Alt+H` | Hide or show the popup |
| `Ctrl+Alt+O` | Change transparency |
| `Ctrl+Alt+T` | Click-through on or off |
| `Ctrl+Alt+PageUp` / `PageDown` | Previous or next answer |

On a Mac use `Cmd+Option` instead of `Ctrl+Alt`. These shortcuts avoid Teams' own `Ctrl+Shift` shortcuts (for example `Ctrl+Shift+H` hangs up a Teams call).

## Requirements

* Windows 10 version 2004 or newer, or Windows 11 (macOS works with the notes below)
* Node.js 20 or newer (only to run from source or build the installer)
* At least one AI key. Paste any of these in **Settings > AI keys**, the app recognises the service by itself:
  * **OpenAI** (`sk-...`): hears the meeting most accurately, writes answers and reads screenshots. Recommended.
  * **Groq** (`gsk_...`): very fast hearing and answers, has a free tier. A good backup.
  * **Google Gemini** (`AIza...` or `AQ....`): hears, answers and reads screenshots. Another backup.
  * **Anthropic Claude** (`sk-ant-...`): answers and reads screenshots, cannot hear.

  With more than one key the app switches to another service by itself if one fails (bad key, no credit, outage). No model names or endpoint URLs to fill in.

## Run it

```bash
npm install
npm start
```

## Build the installers

Every push to `main` builds the Windows and Mac installers on GitHub Actions and attaches them to the release for the version in `package.json` (see `.github/workflows/release.yml`). To publish a new version, raise `version` in `package.json` and push.

To build on your own machine instead:

```bash
npm run dist       # on Windows: dist/Meeting-Copilot-Setup.exe and dist/Meeting-Copilot-Portable.exe
npm run dist:mac   # on a Mac: dist/Meeting-Copilot-Mac-arm64.dmg and dist/Meeting-Copilot-Mac-x64.dmg
```

## First time setup

1. Open **Settings**. Enter your name, paste your AI keys one by one and press **Add key**. Each key is tested straight away. **Test all engines** checks every key again.
2. On the **Meeting** tab, add your resume and choose your level. Click **Sections** to check it was read correctly.
3. Add the documents the meeting may cover.
4. Ask a test question in step 3 of the Meeting tab.
5. **Check the popup is hidden once:** start a meeting, open a Teams test call and share your entire screen. Look at the share preview, or take a screenshot with Snipping Tool. The popup must not appear.

## How answers are produced

1. A local voice detector cuts audio into sentences (about 0.8 s of silence ends a sentence).
2. Each sentence is transcribed. Names and terms from your resume and documents are passed as spelling hints.
3. A quick local check skips lines that are clearly not questions, so you do not pay for small talk.
4. Possible questions go to the answer model with the resume, your level and the documents. Small document sets (under about 13,000 words) are sent in full; larger ones use the best matching sections from a local search index.
5. The model replies `NO_ANSWER` when the line was not really a question, and nothing is shown.

## Privacy and data

* Everything is stored on your computer in `%APPDATA%\Meeting Copilot\data` (resume, documents, settings, meeting notes).
* API keys are encrypted with Windows DPAPI (Keychain on Mac).
* Meeting audio goes to the AI service that does the hearing. The transcript, resume, documents and screenshots go to the service that writes the answers. Make sure that is fine with your company and the people in the meeting.
* Network calls use the Windows proxy and corporate certificates automatically.

## How the hiding works, and its limits

The app calls Electron's `setContentProtection(true)`, which on Windows uses `WDA_EXCLUDEFROMCAPTURE`. Teams, Zoom, Google Meet, OBS and Snipping Tool then skip the window entirely. The screenshot button benefits from the same thing: the popup is not in its own screenshots.

* Needs Windows 10 version 2004 or newer. On older Windows the window shows as a black box instead.
* It hides the window from software capture only, not from a camera or someone looking at your screen.
* On macOS 15 and newer some capture tools ignore it. Keep the popup on a second display or share a single window.

## macOS notes

System audio capture needs macOS 13 or newer and screen recording permission (also needed for the screenshot button). If meeting audio is not picked up, install a loopback driver such as BlackHole, route meeting audio to it, then in **Settings > Listening** turn on **My microphone** and choose the BlackHole device.

## Troubleshooting

| Problem | Fix |
|---|---|
| Headphones button is red | Audio could not be captured. Check sound is playing through your default output device, then end and restart the meeting. |
| Quiet speakers are missed | Raise **Voice sensitivity** in Settings. |
| Background noise gets transcribed | Lower **Voice sensitivity**, or turn off the microphone. |
| Remote voices appear twice | The microphone is on without headphones. Use headphones or turn it off. |
| Screenshot says the model cannot read images | Pick a vision model for Answers (Claude models work). |
| Too many or too few automatic answers | Switch to **Only when I press send** in Settings and use the send button or `Ctrl+Alt+A`. |
| A shortcut does not work | Another app owns it. The popup lists taken shortcuts when the meeting starts. |

## Project structure

```
src/main/main.js        windows, shortcuts, screenshot, capture exclusion, collapse, IPC
src/main/copilot.js     meeting flow: transcript, live bar, question check, streamed answers, notes
src/main/prompts.js     answering prompt with resume, level and documents
src/main/ingest.js      .docx / .pdf / .md / .txt / .html to heading-aware chunks
src/main/retrieval.js   local search over documents, full mode, spelling hints
src/main/ai.js          picks the service and model for each job, falls back when one fails
src/main/providers.js   adapters for OpenAI, Groq, Gemini and Claude (streaming, images, speech)
src/main/store.js       settings, encrypted keys, resume, documents, notes
src/renderer/audio.js   audio capture, resampling, voice detector
src/renderer/setup.*    main window (Add resume, Add document, Settings)
src/renderer/overlay.*  meeting popup
```

## Tests

```bash
npm test        # parsing, search, question detection, engine fallback, meeting flow
npm run e2e     # the real app on a virtual screen with mock AI (Linux, xvfb)
node test/real/run-real.js   # every AI service and model with real keys (OPENAI_API_KEY, GROQ_API_KEY, GEMINI_API_KEY)
npm run e2e     # boots the real app (Linux with xvfb) and runs a full meeting against a mock AI server
```

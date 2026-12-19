<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="128" height="128" alt="Fuchs icon">
</p>

<h1 align="center">Fuchs</h1>

<p align="center">
<b>A Markdown editor for macOS — Live preview embedded charts and diagrams, and a built-in writing agent.</b>
<br>
<sub>With a built-in AI agent on your own provider: Claude, ChatGPT, GitHub Copilot, OpenRouter, OpenAI, or a local model.</sub>
</p>

<p align="center">
  <a href="https://github.com/reevik/Fuchs/releases/tag/v2.1.0"><img src="https://img.shields.io/badge/GET%202.1.0-%23000000.svg?style=for-the-badge&logo=apple&logoColor=white" alt="version"></a>
  <img src="https://img.shields.io/badge/apache%202.0-%23C71A36.svg?style=for-the-badge&logo=apachemaven&logoColor=white" alt="platform">
</p>

<table align="center">
  <tr>
    <td width="50%">
      <img src="docs/screenshots/launcher.png" alt="The vault launcher: recent vaults, open a folder, or create a new vault">
    </td>
    <td width="50%">
      <img src="docs/screenshots/editor-analyze.png" alt="A note in Live Preview beside the file tree, with the AI panel's four tabs: Editorial, Analyze, References and Notes">
    </td>
  </tr>
</table>

---

## What makes it different

### An AI that works on the note, not beside it

Fuchs has its own AI agent, built in: nothing else has to be installed or running.
It answers on a provider of yours, set up in **Settings › AI**:

- **Claude Pro/Max**, **ChatGPT Plus/Pro**, **GitHub Copilot** or **OpenRouter** — sign
  in in the browser, on the plan you already pay for;
- an **Anthropic** or **OpenAI** API key;
- any **OpenAI-compatible** server — Ollama, LM Studio, vLLM — at its address.

Sign-ins and keys stay in the macOS keychain. Pick the provider (or leave it on
Automatic) and each provider's model in the same place. Without a provider, Fuchs is a
complete Markdown editor; the AI panel points to Settings.

In the Editorial chat the agent can also **read and search the rest of your vault**,
and use the tools of your **MCP servers** (Settings › MCP Servers) — an issue tracker,
a database, a calendar. Local servers and remote ones work, including remote servers
that need a sign-in.

- **Editorial chat** (`⌘⇧E`) — talk the note through with the agent. Ask it to add,
  change or remove something and it edits the note directly, as a single `⌘Z`.
  Each note has its own conversation, and it follows the note when you rename or
  move it.
- **Analyze** (`⌘⇧A`) — a quality score for clarity, structure, grammar and tone,
  and specific edits you apply with a click.
- **References** — sources for the note's topic from a live web search, each with a
  summary and why it's relevant, ready to insert as a citation. Uses the provider's own
  search: Claude, ChatGPT, OpenAI and OpenRouter have one.
- **Rephrase, restore diacritics, translate** (`⌘⇧R`, `⌘⇧D`, `⌘⇧T`) on any
  selection. Diacritic restoration is checked to change accents and nothing else.

  <p align="center">
    <img src="docs/screenshots/diacritics.gif" width="640" alt="Turkish typed without accents, selected and restored with ⌘⇧D while the author keeps typing on the next line">
  </p>

- **Collaborative editing with the agent** — Google-Docs style: the passage the agent
  is working on carries its flag, your cursor carries yours, and you keep writing
  elsewhere in the note while it works.

<p align="center">
  <img src="docs/screenshots/collab-editing.png" width="640" alt="The agent rephrasing a paragraph, marked with its flag, while the author keeps typing below it">
</p>

### Vault housekeeping

- **Clean up** — rates every note for completeness in the background and marks the
  half-started ones that look safe to delete.
- **Reorganize** — proposes folders from what your notes are actually about. Review
  the structure before and after; every image and link keeps working, and one click
  undoes it.

### Rich Live Preview

Markdown renders as you write, showing its syntax only on the line you're editing.
**Charts**, **diagrams** (UML, sequence, ER…) and **LaTeX math** render in place —
and **Export as PDF** (`⌘P`) keeps every one of them.

### Content Index

A ` ```content-index ` block renders an always-current contents list of every note
in its folder and below, read from the vault each time it draws so it never goes
stale. `|2` caps the depth; `include-headers=2` adds each note's headings, linked.

### Made for Obsidian vaults

- A vault is a plain folder of Markdown files — no database, no lock-in.
- **`[[Wikilinks]]`** with autocomplete, alongside ordinary relative links.
- **Coloured labels**, stored as frontmatter `tags` so Obsidian sees them too, with
  filtering by label.
- **Hidden notes** stay out of sight, and are never sent to the AI.

## Getting started

1. Download the latest Fuchs release and install it. Recent changes are in the
   [changelog](CHANGELOG.md).
2. For the AI features, open Settings › AI and sign in to a provider, or add an API
   key. Add MCP servers in Settings › MCP Servers if you like.

> The build is ad-hoc signed rather than notarised, so macOS warns on first launch — right-click → **Open**.

### Building from source

Requires [Rust](https://rustup.rs) and [Node.js](https://nodejs.org).

```sh
npm install
npm run tauri dev     # run in development
npm run tauri build   # produce a .app and .dmg
```

## Licence

Licensed under the Apache License, Version 2.0 — see [LICENSE](LICENSE) for the
full text, also available at <https://www.apache.org/licenses/LICENSE-2.0>.

Fuchs bundles open-source packages under their own licences (mostly MIT,
Apache-2.0, BSD and ISC). The app lists every one, with its licence text, under
**Fuchs ▸ About Fuchs**; see also [NOTICE](NOTICE).

Unless required by applicable law or agreed to in writing, software distributed
under the Licence is distributed on an **"AS IS" BASIS, WITHOUT WARRANTIES OR
CONDITIONS OF ANY KIND**, either express or implied. See the Licence for the
specific language governing permissions and limitations under it.

© 2026 Erhan Bağdemir

<p align="center"><img src="assets/logo-horizontal.svg" width="360" alt="Linger"></p>

<p align="center"><b>Linger is an open-source personal agent with a Claude-class brain running locally on your PC.</b></p>

<p align="center">
  <b>Open-Source</b>&nbsp;&nbsp;·&nbsp;&nbsp;<b>Local AI</b>&nbsp;&nbsp;·&nbsp;&nbsp;<b>Consumer Macs &amp; PCs</b>
</p>

<p align="center">
  <a href="https://docs.heylinger.com/"><img height="28" alt="Documentation" src="https://img.shields.io/badge/Docs-0975ce?style=for-the-badge"></a>
  <a href="https://github.com/simplexai-labs/PolyStrata"><img height="28" alt="Powered by PolyStrata" src="https://img.shields.io/badge/Powered%20by-PolyStrata-1a1a16?logo=github&logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://github.com/Niko1221/Strata"><img height="28" alt="Powered by Strata" src="https://img.shields.io/badge/Powered%20by-Strata-1a1a16?logo=github&logoColor=white&amp;style=for-the-badge"></a>
</p>

<p align="center">
  <a href="https://discord.gg/bmgnw6pdZ7"><img height="28" alt="Join our Discord" src="https://img.shields.io/badge/Discord-5865F2?logo=discord&amp;logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://x.com/HeyLingerAI"><img height="28" alt="Follow on X" src="https://img.shields.io/badge/@HeyLingerAI-000000?logo=x&logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://www.youtube.com/@HeyLingerAI"><img height="28" alt="YouTube" src="https://img.shields.io/badge/YouTube-FF0000?logo=youtube&logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://www.reddit.com/user/HeyLinger/"><img height="28" alt="Reddit" src="https://img.shields.io/badge/Reddit-FF4500?logo=reddit&logoColor=white&amp;style=for-the-badge"></a>
  <a href="https://linux.do"><img height="28" alt="LINUX DO" src="https://img.shields.io/badge/LINUX%20DO-Community-blue?style=for-the-badge"></a>
</p>

<p align="center"><a href="assets/linger-story.mp4"><picture><source media="(prefers-reduced-motion: reduce)" srcset="assets/linger-story-poster.jpg"><img src="assets/linger-story.webp" width="900" alt="Linger in 28.5 seconds: a metal laptop opens, sets up a local model and connects apps. Mail, chats and meetings become shared memory. One request assembles an agent team; an agent uses the browser and waits for approval before sending an email. A timely reminder leads to a calendar booking, then the laptop closes."></picture></a></p>

- **A Claude-class brain, running locally.** A 125B model on a 12 GB GPU, on everyday Macs and PCs.
- **The Grok Bot experience on your PC.** Zero token fees for local inference.
- **A loyal AI sidekick.** It remembers what matters, proactively gets things done, and keeps your data on your device.

## 📣 Latest news

- 🚀 **2026-12:** Added [PolyStrata v0.2.20-poly.10](https://github.com/simplexai-labs/PolyStrata/releases/tag/v0.2.20-poly.10) with **Qwen4-35B-A3B** (native vision, embedded MTP, true zero-thinking `none` reasoning effort) and **BasinKV** sparse long-context KV offload across Windows/Linux CUDA and Apple Silicon Metal — **82–94 tok/s** at **128K** (`UD-Q3_K_XL`, 8 GB NVIDIA VRAM cap), **131–191 tok/s** up to **256K** on an RTX 4090 D 24 GB (`UD-Q4_K_XL`), and **105 tok/s** at **256K** on Apple M5 Ultra Metal (`UD-Q4_K_XL`). Install it from **Settings › Models** in Linger Desktop `0.2.1`. ⚡
- 🚀 **2026-11:** Added [PolyStrata v0.2.20-poly.6](https://github.com/simplexai-labs/PolyStrata/releases/tag/v0.2.20-poly.6) with **Inkling 2 Mini** support — up to **53 tok/s** on an 8 GB laptop GPU, **68 tok/s** on a 12 GB RTX 3060, and **196 tok/s** on an RTX 5090. ⚡

## Cool features

### Local models: A Claude-class brain on a 12 GB GPU

<a href="docs/local-inference.md"><img src="assets/feature-local-moe.webp" width="100%" alt="Local models: run a 125B model on a 12 GB GPU, powered by PolyStrata. Two panels compare the same model, Qwen3.8-Flash-Next (125B), whose 2-bit file is 39 GB. GPU only, the baseline: the whole model has to fit on the card; it slides onto a 12 GB GPU, only 12 GB fits and the other 27 GB has nowhere to go, so it needs 39 GB or more of VRAM, more than an RTX 5090. With PolyStrata: for each token a router picks a few experts and sends it down a wire to where they sit. The experts used most stay on the 12 GB GPU, those used sometimes wait in 64 GB of RAM and those used rarely on the SSD. An expert in RAM that keeps being picked moves up to the GPU, and one picked on the SSD is read into RAM. Result: 45.5 tokens per second on a 12 GB RTX 3060"></a>

Efficient AI model–harness co-design brings a full local agent to consumer Macs and PCs. Our MoE inference engine, PolyStrata, keeps a model's busiest experts on your GPU and the rest in RAM or on SSD, so larger models run with less GPU memory: the **125B** Qwen3.8-Flash-Next runs on a **12 GB card** with 64 GB of RAM. The model runs on your own machine instead of a remote server, so there is no cloud bill and no token fee. With **BasinKV** sparse KV offload in PolyStrata `v0.2.20-poly.10`, long conversations up to **128K–256K** also stay within consumer VRAM limits instead of running out of memory — including **Qwen4-35B-A3B** with native vision (`mmproj-BF16`), embedded MTP speculative decoding, and native Apple Silicon Metal support.

<details open>
<summary><b>New · Qwen4-35B-A3B (PolyStrata v0.2.20-poly.10):</b> 128K–256K long-context speeds across 8 GB, 24 GB and Apple Silicon</summary>

<table>
  <tr>
    <th align="left" width="2400">Hardware</th>
    <th align="left" width="3200">Quant &amp; config</th>
    <th align="center" width="1300">Context</th>
    <th align="center" width="2100">Decode, tok/s</th>
    <th align="center" width="1000">NIAH</th>
  </tr>
  <tr><td>8 GB NVIDIA VRAM cap (CUDA 13)</td><td><code>UD-Q3_K_XL</code> · BasinKV + MTP (Linger 8–16 GB tier)</td><td align="center">8K → 128K</td><td align="center"><b>82–94</b></td><td align="center">PASS</td></tr>
  <tr><td>Laptop RTX 5060 8 GB (Windows CUDA 13)</td><td><code>UD-IQ2_XS</code> · BasinKV (peak VRAM flat at 6.1 GiB)</td><td align="center">8K → 256K</td><td align="center"><b>50.0 → 33.6</b></td><td align="center">5/5 PASS</td></tr>
  <tr><td>RTX 4090 D 24 GB (Linux CUDA 13)</td><td><code>UD-Q4_K_XL</code> · BasinKV + MTP (Linger 24 GB tier)</td><td align="center">8K → 256K</td><td align="center"><b>131–191</b> (short MTP 207–225)</td><td align="center">PASS</td></tr>
  <tr><td>Apple M5 Ultra (macOS Metal)</td><td><code>UD-Q4_K_XL</code> · Native Metal FP16 KV + MTP</td><td align="center">8K → 256K</td><td align="center"><b>121 → 105</b> (short MTP 124–148)</td><td align="center">5/5 PASS</td></tr>
</table>

See [PolyStrata Qwen4](https://github.com/simplexai-labs/PolyStrata/blob/main/docs/models/qwen4.md) and [BasinKV](https://github.com/simplexai-labs/PolyStrata/blob/main/docs/BASINKV.md) for methodology and settings; with DFlash2 speculative decoding, peak decode reaches **399 tok/s** on RTX 4090 D (`UD-IQ2_XS`) and **305 tok/s** on RTX PRO 6000 (`UD-Q4_K_XL`).

</details>

<details>
<summary><b>Speed:</b> how fast eight MoE models write on 8, 12 and 32 GB GPUs</summary>

<table>
  <tr>
    <th align="center" width="2200">Writing, tokens per second</th>
    <th align="center" width="2600">Laptop RTX 4070<br>8 GB</th>
    <th align="center" width="2600">RTX 3060<br>12 GB</th>
    <th align="center" width="2600">RTX 5090<br>32 GB</th>
  </tr>
  <tr><td>Qwen3.8-Flash-Next</td><td align="center">—</td><td align="center">45.5</td><td align="center">179</td></tr>
  <tr><td>LFM2.5-24B-A2B</td><td align="center">70–73</td><td align="center">97.8</td><td align="center">480–485</td></tr>
  <tr><td>Flint 40B-A2.5B</td><td align="center">61–63</td><td align="center">65.5</td><td align="center">251–252</td></tr>
  <tr><td>Qwen3.6-35B-A3B</td><td align="center">94–100</td><td align="center">91.8</td><td align="center">394–395</td></tr>
  <tr><td>Ornith 1.5</td><td align="center">76–82</td><td align="center">80–82</td><td align="center">316–319</td></tr>
  <tr><td>Gemma 4 26B-A4B</td><td align="center">92–93</td><td align="center">78.0 (Q4 file)</td><td align="center">353–356</td></tr>
  <tr><td>Tiel Coder 35B-A3B</td><td align="center">83</td><td align="center">78.8</td><td align="center">337–345</td></tr>
  <tr><td>Inkling 2 Mini</td><td align="center">53</td><td align="center">68</td><td align="center">196</td></tr>
</table>

Full results across all supported models can be found in [PolyStrata](https://github.com/simplexai-labs/PolyStrata#how-fast-is-it).

</details>

### Model Autopilot: The smartest model your machine can run

<a href="docs/local-inference.md#planning"><img src="assets/feature-model-autopilot.webp" width="100%" alt="Model Autopilot: the smartest model your machine can run. Top left, architecture search in our lab: 49 language models, the llama.cpp and PolyStrata engines, weights from IQ1_M to Q8_0, context from 64K to 256K with q8 or q4 KV, tested tier by tier on NVIDIA 8 to 96 GB and Mac 16 to 128 GB. It feeds the catalog. Top right, recommendation on your computer at install: 1 detect your GPU, VRAM, RAM and bandwidth; 2 fit: weights and KV stay in memory with 64K context or more, and MoE experts can wait in RAM; 3 rank the smartest first by SimplexAI score, then the fastest; 4 install, counted only after it answers a real question. Bottom, what your machine gets on the SimplexAI score scale, zoned Everyday helper 25 to 35, Capable assistant 35 to 50, Frontier class 50 to 60 and Cutting edge 60 to 80. Cloud models above the scale: Gemini 2.5 Pro 34.9, Claude Sonnet 4.6 53.6, Claude Opus 4.6 58.7, GPT-5.5 62.7. Machines below it, each with its device mark and its model publisher's mark: Mac 16 GB, Spark-X2.6-4B, 31.5; Mac 24 GB, Underdog-Saluki-27B, 48.4; RTX 8 GB, Qwen3.8-Flash-Next, 51.9; Mac 32 GB, Inkling 2 Mini, 54.2; RTX 24 GB, Qwen3.8-Flash-Next, 59.3. How the score is made, roughly: 38% coding, 19% research, 19% professional work, 14% knowledge and 10% human preference, minus the compression loss"></a>

One command detects your hardware, recommends the best model, installs it and checks it. In our lab we run an architecture search: 49 language models, two inference engines, quantizations from 1-bit to 8-bit and context windows from 64K to 256K, tested tier by tier on NVIDIA cards and Macs. On your computer, the installer reads your GPU, memory and bandwidth, keeps only what fits with at least a 64K context, picks the smartest model and then the fastest, and counts it as installed only after it answers a real question.

<details open>
<summary><b>By machine:</b> what each Mac and RTX tier gets, how fast it writes and which cloud model it matches</summary>

<!-- BEGIN GENERATED: public-tiers tiers, from llm-inference-lab docs/public-tiers.json; run scripts/public_tiers_sync.py there, do not edit here -->

<table>
  <tr>
    <th align="left" width="2400">Hardware</th>
    <th align="left" width="2600">Recommended model</th>
    <th align="center" width="1500">Writing, tok/s</th>
    <th align="center" width="1200">SimplexAI</th>
    <th align="left" width="2700">Compares with</th>
  </tr>
  <tr><td>Mac 16 GB</td><td>Spark-X2.6-4B Q4_K_M</td><td align="center">41</td><td align="center">31.5</td><td>≈ Gemini 2.5 Pro</td></tr>
  <tr><td>Mac 24 GB</td><td>Inkling 2 Mini UD-IQ3_XXS</td><td align="center">29.9</td><td align="center">53.4</td><td>≈ Claude Sonnet 4.6</td></tr>
  <tr><td>Mac 32 GB</td><td>Inkling 2 Mini UD-Q4_K_M</td><td align="center">30</td><td align="center">54.2</td><td>≈ Claude Sonnet 4.6</td></tr>
  <tr><td>Linux NVIDIA 8 GB + 32 GB</td><td>Inkling 2 Mini UD-Q3_K_XL</td><td align="center">50</td><td align="center">53.9</td><td>≈ Claude Sonnet 4.6</td></tr>
  <tr><td>Linux NVIDIA 12 GB + 32 GB</td><td>Inkling 2 Mini UD-Q3_K_XL</td><td align="center">68</td><td align="center">53.9</td><td>≈ Claude Sonnet 4.6</td></tr>
  <tr><td>Linux NVIDIA 24 GB + 64 GB</td><td>Qwen3.8-Flash-Next GSQ-RCO IQ2_XS†</td><td align="center">128.5</td><td align="center">58.8</td><td>≈ Claude Opus 4.6</td></tr>
</table>

Full benchmarks, test conditions, and scoring details: [docs.heylinger.com/hardware/benchmarks](https://docs.heylinger.com/hardware/benchmarks).

<!-- END GENERATED: public-tiers tiers -->

</details>

Want to try **Qwen4-35B-A3B** right away? Open **Settings › Models** and install it from the Model Library: `UD-Q3_K_XL` runs at 128K–256K with BasinKV on 8–16 GB NVIDIA GPUs, and `UD-Q4_K_XL` runs at 256K on 24 GB+ NVIDIA GPUs and 48 GB+ Apple Silicon Macs, with selectable **Hugging Face** and **ModelScope** download sources.

### Linger Benchmark: Local agents tested on real everyday work

<img src="assets/feature-benchmark.webp" width="100%" alt="Linger Benchmark: overall pass rate across 4 models on 36 valid tasks, goal_reached %, higher is better: Inkling 2 Mini (Local - RTX 5060 8GB) 55.6% (20/36), GPT-5.6-Sol 41.7% (15/36), Ornith 1.5 9B (Local - RTX 5060 8GB) 33.3% (12/36), GPT-5.6-Luna 22.2% (8/36)">

We evaluate full personal-agent workflows end to end across 36 real-world tasks spanning scheduling, fact auditing, proactive follow-ups, office documents, inbox triage and multi-agent teamwork. Running locally on a consumer RTX 5060 8 GB, Inkling 2 Mini reaches 55.6% (20/36), ahead of GPT-5.6-Sol (41.7%) and GPT-5.6-Luna (22.2%).

### Wiki and memory: It remembers your business

<a href="docs/wiki-and-memory.md"><img src="assets/feature-locomo.webp" width="100%" alt="Wiki and memory: 95% on the LoCoMo memory benchmark. LoCoMo accuracy on questions about long conversations, higher is better: Linger 95%, Zep 94.7%, Mem0 92.5%, EverMemOS 92.3%, Hindsight 92%, Backboard 90%, MemOS 88.83%, Memobase 75.78%, Letta 74%, GPT-4o-mini Full Context 72.9%, OpenAI Memory 52.9%"></a>

Tell one agent, and every agent knows. Another Me reads back through your inbox, then each night files your mail, chats and meetings into wiki pages that every agent can search. It keeps the information, preferences and decisions that matter across conversations, on your device instead of in a provider's account.

<details>
<summary><b>How it works:</b> your sources become wiki pages every night, and every agent searches them</summary>

<a href="docs/wiki-and-memory.md"><img src="assets/card-memory.webp" width="100%" alt="Wiki and memory: tell one agent, every agent knows. Your sources, Gmail, Outlook, Slack, Calendar, meetings, files and agent chats, flow into a nightly update at 00:00. A model proposes edits section by section: add “Pricing: $48k, 200 seats”, rewrite the Directions with a reason, add the open item “revised quote”; every edit is checked against the page it replaces. The checked edits land in the personal wiki, a graph with one page per entity: clients Acme and Globex, contacts Dana Lee and Sam Park, the project Acme rollout, the sessions Weekly sync and Acme call. The pages move aside to make room, a new Topic page, Pricing, joins the graph and the Acme rollout page lights up. Then an agent searches for “Acme rollout pricing, 200 seats, revised quote”: the rest of the graph dims and three pages are ranked, 1 Pricing, 2 Acme rollout, 3 Acme call"></a>

</details>

### Proactive Another Me: It speaks up when it matters

<a href="docs/proactive.md"><img src="assets/card-proactive.webp" width="100%" alt="Proactive Another Me: it speaks up when it matters. On the left, Another Me decides on each event along a timeline; on the right, your chat with it. Mon 09:12, Gmail, Dana Lee asks for the quote by Friday: general rules, due later, so it follows up later and sets a check for Wed 09:00. Mon 10:40, Slack #random asks about lunch: not yours, it stays silent. Mon 21:30, the standup moved to 10:00: it changed, so it tells you now, and the chat shows “Standup moved to 10:00 tomorrow.” At 22:00 the sun turns to a moon and quiet hours begin: Mon 23:10, a newsletter is only recorded, and the chat notes that nothing is sent from 22:00 to 08:00. Wed 09:00, Monday's check comes back and it tells you “Dana's revised quote is due Friday.” Wed 11:20, Tom at Acme signed the order: your rule for client replies says tell now, so it does"></a>

It reaches out first. Another Me watches your inbox, calendar and Slack, follows up and moves work forward, and messages you only when something needs you. And it improves itself recursively: every night it reads how its own messages landed and rewrites the rules it decides by, so every "not now" makes tomorrow's judgment sharper.

#### How it learns: recursive self-improvement, every night

Every message Another Me sends on its own is also a test. Each night, Dreaming reads how those messages landed and rewrites the rules Another Me decides by; the next day it decides with the new rules, and how those land feeds the next night. No retraining: what it learned stays a short list of rules.

<details>
<summary><b>Implicit reinforcement:</b> push back on the same kind twice, and it becomes a rule</summary>

You never state the rule; Another Me reads it from how you react. Want it sooner twice, and it tells you right away; turn it down twice, and it stays quiet.

<a href="docs/proactive.md#learning-rules"><img src="assets/proactive-learn-sooner.webp" width="100%" alt="How it learns: wanted it sooner twice, now it tells you right away. Wed, Oct 28: Another Me reminds you the AWS invoice is due today, and you reply “Today? It came in last week. I'd rather have heard when it arrived.” That night, Dreaming keeps a clue: AWS invoice, vendor invoices, tell now, seen 1. Wed, Nov 4: the Figma invoice is due soon, and you reply “Again, should have pinged me when it came.” That night a second clue of the same kind arrives, and the two become one rule in Your rules: Vendor invoices → Tell now"></a>

<a href="docs/proactive.md#learning-rules"><img src="assets/proactive-learn-fewer.webp" width="100%" alt="How it learns: didn't need it twice, now it stays quiet. Mon, Nov 2: Another Me tells you your Uniqlo order is out for delivery, and you reply “No need to tell me this.” That night, Dreaming keeps one clue for deliveries, stay silent, seen 1. Thu, Nov 5: it tells you your Muji package arrives tomorrow, and you react with a yawn. That night the same clue counts it, seen 2, and becomes an area rule: Deliveries → Stay silent"></a>

</details>

<details>
<summary><b>Direct response:</b> say how you want it, and one Dreaming makes it a rule</summary>

No second time needed. Name the kind and it changes whether you are told; name the hour and it changes when.

<a href="docs/proactive.md#learning-rules"><img src="assets/proactive-learn-direct.webp" width="100%" alt="How it learns: say it directly, and one Dreaming makes it a rule. Named the kind: on Thu, Oct 29 Another Me reminds you Acme is waiting on your revised quote, and you reply “Wait, they replied Monday? When a client replies, tell me right away.” Dreaming reads the kind, client replies, and the decision, tell now; no clue is needed, and after one Dreaming Your rules has Client replies → Tell now. Named the hour: at 21:40 the same day it tells you tomorrow's standup moved, and you reply “Not at this hour. Stuff like this can wait on my list.” Dreaming reads the kind, meeting changes, the window, after 21:00, and the decision, follow up later; other hours are unchanged and it is never silent. After one Dreaming: Meeting changes, after 21:00 → Follow up later"></a>

</details>

### More features

- **[Desktop and browser](docs/desktop-and-browser.md):** Your apps, your Chrome, already signed in. Agents open the apps on your Mac, Windows PC or Linux desktop and click and type the way you do, and on a Mac or Windows PC they work in your everyday Chrome with the sign-ins you already have.
- **[Agent teams](docs/team-md.md):** One plan for every agent. When a job needs more than one agent, Another Me brings in the agents you have, creates the ones it is missing, and writes one `team.md` that they all follow.
- **[Task delegation](docs/task-delegation.md):** Long work runs in the background while the chat stays with you. An agent hands long work to background copies of itself and keeps talking with you while the work runs.
- **[Model scheduling](docs/model-scheduling.md):** One model, many agents, your work first. Every agent, approval and background job shares the local model, so work you are waiting for starts at once and background work waits until the model is quiet.
- **[Bring your own runtime](docs/local-inference.md):** Claude Code, Codex, Pi or Antigravity, on your GPU or your subscription. Each runs as it always does, on local models or on the plan you already pay for.
- **[Voice](docs/voice.md):** Record a meeting with a live transcript, ask what was said, and hand the follow-ups to Another Me — plus local Read aloud TTS and low-latency streaming voice replies paired with zero-thinking local models.

## Quick start

### Option 1: the desktop app (Beta)

> [!NOTE]
> The desktop app is currently in **Beta** and under active development. You may
> run into rough edges during installation or updates (for example, Windows
> SmartScreen warnings while the Windows installer is unsigned, or a longer
> first-run setup while local runtimes and models download). If something fails,
> see [Install the desktop app](https://docs.heylinger.com/install/desktop-app),
> ask in [Discord](https://discord.gg/bmgnw6pdZ7), or
> [open an issue](https://github.com/simplexai-labs/linger/issues).

For one person on one computer. Choose your platform below. The app
opens Linger, connects this computer and runs its agents. Its two-step setup
(choose a model source, then Install) sets up a Linger server on this computer
too; the ready screen keeps its sign-in details folded away, where you can
copy them or change the password.

| Platform                                                                                       | Package                                                                                            |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [macOS 14.0 or later, Apple silicon](https://github.com/simplexai-labs/linger/releases/latest) | `Linger-<version>-macos-arm64.dmg`                                                                 |
| [macOS 14.0 or later, Intel](https://github.com/simplexai-labs/linger/releases/latest)         | `Linger-<version>-macos-x64.dmg`                                                                   |
| [Windows x64](https://github.com/simplexai-labs/linger/releases/latest)                        | `Linger-<version>-windows-x64-setup.exe`, or `-windows-x64-portable.zip` to run without installing |
| [Linux x64](https://github.com/simplexai-labs/linger/releases/latest)                          | `Linger-<version>-linux-x64.tar.gz` (glibc 2.35 or newer)                                          |

Check each download against `SHA256SUMS.txt` from the same release.

On Windows, the desktop app includes PowerShell and Git Bash for its bundled
agent tools. You do not need to install WSL to use those tools. Closing the
window can leave Linger running in the notification area. To stop the local
services managed by Desktop, right-click the Linger tray icon and choose
**Quit Linger**.

After installing, open **Settings › Models** to install **Qwen4-35B-A3B** from
the Model Library and choose **Hugging Face** or **ModelScope** as your
download source.

Already running a local model server? [Connect it through BYOK](docs/local-inference.md#reuse-a-running-local-model-server)
from setup or **Settings › Models**.

See [Install the desktop app](https://docs.heylinger.com/install/desktop-app)
for the install steps and for help when setup fails.

### Option 2: Docker Compose

For a server that several computers share, or to build from source. You need
Docker with Compose and at least 5 GiB of memory for its virtual machine.

```bash
git clone https://github.com/simplexai-labs/linger.git
cd linger
cp .env.example .env
docker compose up --build --detach --wait
```

Create the owner account. As written, it signs in as `owner@linger.local` with
the test password `test1234`; replace either one to use your own:

```bash
printf '%s\n' 'test1234' | docker compose exec -T teamhub \
  teamhub-account create-owner --email owner@linger.local --password-stdin
```

Change the test password in **Settings › Account** before other people can
reach the server.

Open <http://localhost:3000> and sign in. The app then shows the commands that
connect your computer. See
[Install with Docker Compose](https://docs.heylinger.com/install/docker-compose)
to serve other computers on your network and to turn on voice.

#### Local models

The Compose containers run only the Linger server; models and agents run on the
computer you connect. Run the guided installer on that computer:

```bash
# macOS (Apple silicon) or Linux
./scripts/install/install.sh
```

```powershell
# Windows (x64, ordinary non-elevated PowerShell)
powershell -ExecutionPolicy Bypass -File .\scripts\install\install.ps1
```

It checks your hardware, installs and verifies a local model after your
approval, and connects `linger-computer` to your Linger server. Pass `--help`
for day-2 commands (`--status`, `--up`, `--remove`), or see
[Bring your own runtime](docs/local-inference.md) for other model setups.

If Compose ports are busy, the installer offers to select free ports. It saves
LiveKit's port mappings and matching RTC startup arguments in
`.local/compose.ports.yml` and enables the override through `.env`. This requires
Docker Compose 2.24.4 or later. Rerunning the installer reuses those ports.

## Learn more

The full documentation lives at **[docs.heylinger.com](https://docs.heylinger.com/)**.

<table>
  <tr>
    <th width="180" align="left"><img src="assets/learn/set-up.svg" width="18" height="18" alt="">&nbsp;Set up</th>
    <th width="520" align="left">What it covers</th>
  </tr>
  <tr>
    <td><a href="https://docs.heylinger.com/install/desktop-app">Desktop app (Beta)</a></td>
    <td>Install the app, or build it from source.</td>
  </tr>
  <tr>
    <td><a href="https://docs.heylinger.com/models/choose-a-runtime">Choose a runtime</a></td>
    <td>Claude Code, Codex, Pi or Antigravity, on local models or a subscription.</td>
  </tr>
  <tr>
    <td><a href="docs/self-hosting.md">Self-hosting</a></td>
    <td>Run it with Docker Compose to serve several computers.</td>
  </tr>
  <tr>
    <td><a href="docs/self-hosting.md#troubleshooting">Troubleshooting</a></td>
    <td>Fixes for when something does not start.</td>
  </tr>
</table>

## Contributors

<p>
  <a href="https://github.com/simplexai-labs/linger/graphs/contributors">
    <img alt="Linger contributors" src="https://raw.githubusercontent.com/simplexai-labs/linger/contributors/contributors.svg" />
  </a>
</p>

New here? Read the [contribution guide](CONTRIBUTING.md) and pick a [good first issue](https://github.com/simplexai-labs/linger/issues?q=is%3Aissue%20state%3Aopen%20label%3A%22good%20first%20issue%22).

## Community & Contact

Choose the channel that best fits your question:

- [GitHub Issues](https://github.com/simplexai-labs/linger/issues): report reproducible bugs and track engineering work. Read the [contribution guide](CONTRIBUTING.md) before opening one.
- [Email](mailto:tonyzhang@simplexai.com): write to tonyzhang@simplexai.com for anything that does not fit an issue.
- [Security policy](SECURITY.md): report a vulnerability privately, never in a public issue.

Star Linger on GitHub to follow along, and choose **Watch → Custom → Releases** to hear about every new release.

<a href="https://github.com/simplexai-labs/linger"><img src="assets/github-star.webp" width="100%" alt="Starring simplexai-labs/linger on GitHub: the camera zooms in on the Star button, which shows 349; a click turns it into Starred 350"></a>

## Acknowledgements

Linger is built on these open-source projects:

- **[PolyStrata](https://github.com/simplexai-labs/PolyStrata):** Runs local models with GPU expert caching, sparse long-context KV offload (BasinKV), and native Apple Silicon Metal support.
- **[Strata](https://github.com/Niko1221/Strata):** The inference engine PolyStrata is built on. It runs Qwen3.8-Flash-Next.
- **[BlockNote](https://github.com/TypeCellOS/BlockNote), [Yjs](https://github.com/yjs/yjs) and [Hocuspocus](https://github.com/ueberdosis/hocuspocus):** Power the documents that people and agents edit together.
- **[Hindsight](https://github.com/vectorize-io/hindsight):** Where agent memory's fact extraction and search come from.
- **[Cua](https://github.com/trycua/cua):** Lets agents use the apps on your desktop.
- **[LiveKit](https://github.com/livekit/livekit):** Carries the audio for voice and meetings.
- **[River](https://github.com/riverqueue/river):** Runs TeamHub's background jobs.
- **[NOTICE](NOTICE):** Lists every third-party component, what we adapted from it, and the license that applies.

Thank you to the open-source community for libraries this powerful and this simple: they let us focus on the product itself, and we hope our projects will in turn give everyone an easier-to-use knowledge base.

## Feature Request

Have an idea? [Open a feature request](https://github.com/simplexai-labs/linger/issues/new?template=feature_request.yml) and describe the problem it would solve.

## Star History

<a href="https://www.star-history.com/#simplexai-labs/linger&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=simplexai-labs%2Flinger&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=simplexai-labs%2Flinger&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=simplexai-labs%2Flinger&type=date&legend=top-left" />
  </picture>
</a>

## License

This repository is licensed under the [Linger Open Source License](LICENSE),
based on Apache 2.0 with additional conditions. [NOTICE](NOTICE) lists
third-party code and the logos and images that this license does not cover.

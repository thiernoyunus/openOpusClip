<p align="center"><img src="docs/images/icon.png" width="112" alt="OpenOpusClips app icon"></p>

<h1 align="center">OpenOpusClips</h1>

<p align="center"><strong>Turn long videos into short clips, then fix them before you post.</strong></p>

<p align="center"><a href="https://github.com/thiernoyunus/openOpusClip/releases/latest">Download</a> · Mac (Apple silicon and Intel) · Windows · Free and open source</p>

![OpenOpusClips editor: a podcast clip with the guest on top and the host below, big yellow-and-white captions, and caption styles to pick from on the right](docs/images/editor.jpg)

## Let AI find the best moments

Paste a YouTube link or drop in one or more videos. The app listens to the whole thing, picks the moments worth sharing, and cuts them into vertical shorts with captions and titles.

<p align="center"><img src="docs/images/clips.jpg" width="650" alt="A grid of finished clips, each with a title, a score and its length"></p>

## Keep both people on screen

In a podcast, the best moments are often the back-and-forth. The editor can stack the guest on top and the host below, show up to four people, or put a screen recording above the speaker. You choose per moment, and you can change it later without starting over.

## Captions that pop

Turn on captions and pick a style: big bold words, a word-by-word bounce, a typewriter look and many more. Cut words straight from the transcript, clean up pauses in one click, then export.

## Make a trailer for the whole episode

Give it a full episode and it writes one gripping trailer from the best moments, in the style of *The Diary of a CEO*: a strong opening line, the story, and a cliffhanger at the end. Then it opens in the editor so you can fine-tune it.

<p align="center"><img src="docs/images/trailer.jpg" width="650" alt="The Podcast Trailer screen with a box to paste a YouTube link or upload an episode"></p>

## Post it when you're ready

Download your clips, or publish and schedule them to TikTok, Instagram, YouTube and more (needs a free Zernio account).

## Get started

[Download the app](https://github.com/thiernoyunus/openOpusClip/releases/latest) for your computer. The first time you open it, go to **Settings** and paste a free [Google Gemini key](https://aistudio.google.com/app/apikey). You can also sign in with ChatGPT or use another AI service for the text parts.

## Build it yourself

You'll need Python 3.11, Node.js and FFmpeg. Install with `pip install -r requirements.txt`, then run `npm install` inside `dashboard`, `remotion` and `render-service`. Start everything with `./start-local.sh` and open `http://localhost:5175/#app`. Or run `docker compose up --build`.

## Credits

The example pictures show a clip from *The Diary of a CEO* only to demonstrate the app. Built on [OpenShorts](https://github.com/mutonby/openshorts). Animated emoji are [Google Noto Emoji](https://googlefonts.github.io/noto-emoji-animation/) (CC BY 4.0). MIT License.

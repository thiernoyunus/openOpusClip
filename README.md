<p align="center"><img src="docs/images/icon.png" width="112" alt="OpenOpusClips app icon"></p>

<h1 align="center">OpenOpusClips</h1>

<p align="center"><strong>Turn long videos into short clips, then fix them before you post.</strong></p>

<p align="center"><a href="https://github.com/thiernoyunus/openOpusClip/releases/latest">Download</a> · Mac (Apple silicon and Intel) · Windows · Free and open source</p>

![OpenOpusClips editor with a clip open: editable transcript on the left, vertical preview in the middle, timeline below](docs/images/editor.jpg)

## Let AI find the best moments

Paste a YouTube link or drop in one or more videos. The app listens to the whole thing, picks the moments worth sharing, and cuts them into vertical shorts with captions and titles.

<p align="center"><img src="docs/images/clips.jpg" width="650" alt="A grid of finished clips, each with a title, a score and its length"></p>

<sub>Example pictures made from NASA's public video "Earthrise: A Conversation with Apollo 8 Astronaut Bill Anders".</sub>

## Fix anything the AI got wrong

Open any clip in the editor. Cut words straight from the transcript, clean up pauses and filler words in one click, or extend a clip that ends too soon. Pick who's on screen: one speaker, two stacked, up to four, or a screen recording with the speaker below. Add captions, text, transitions and music, then export.

## Post it when you're ready

Download your clips, or publish and schedule them to TikTok, Instagram, YouTube and more (needs a free Zernio account).

## Get started

[Download the app](https://github.com/thiernoyunus/openOpusClip/releases/latest) for your computer. The first time you open it, go to **Settings** and paste a free [Google Gemini key](https://aistudio.google.com/app/apikey). You can also sign in with ChatGPT or use another AI service for the text parts.

## Build it yourself

You'll need Python 3.11, Node.js and FFmpeg. Install with `pip install -r requirements.txt`, then run `npm install` inside `dashboard`, `remotion` and `render-service`. Start everything with `./start-local.sh` and open `http://localhost:5175/#app`. Or run `docker compose up --build`.

## Credits

Built on [OpenShorts](https://github.com/mutonby/openshorts). Animated emoji are [Google Noto Emoji](https://googlefonts.github.io/noto-emoji-animation/) (CC BY 4.0). MIT License.

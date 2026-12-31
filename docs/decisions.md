# Decisions

What was decided, what was tried and dropped, and specs for work that is not built yet.
How things work today is in the code.

## Editor

- **Framing is data, not pixels.** Each clip keeps its 16:9 source and a `framing.json`
  (schema: `remotion/src/lib/types.ts`). Preview and export run the same Remotion
  composition, so what you see is what you get. That is why Remotion stays.
- **Remotion, not react-video-editor.** That project needs Next.js, WebCodecs and a paid
  licence. It was only used as a design reference.
- **Manual reframe is a window over the 16:9 source**, not dragging on the canvas. It
  avoids inverse crop maths.
- **Do not make the preview faster by lowering `compositionWidth`/`compositionHeight`.**
  Tried and reverted: the Player already draws at display size, so it gained nothing and
  moved captions away from where the export puts them. Profile first.
- **Extending a clip only appends to the end of its source file.** Existing frame numbers
  never shift, so captions, cuts and overlays stay valid.
- **Upload first.** Media and sound panels put the user's own files on top and stock search
  below. No music catalogue, by the owner's choice (keep it halal).
- **AI-generated b-roll is parked.** Image generation needs a paid Gemini key, so Settings
  would need a second, clearly labelled key.

## Finding clips

- **Long videos are searched in parts of up to 20 minutes.** Asked for "3-15 clips" of a
  whole 94-minute episode, the model named 8; OpusClip made 44. Each part is asked for about
  one clip per 2 minutes, and the results are ranked together. When the user typed what to
  look for, the model sees the whole video at once, because such a request can be about all of it.
- **No whole-video analysis.** Sending video to Gemini was estimated at over $5 for a
  one-hour podcast. Audio is about $0.05 an hour and is the way to add tone awareness.
- **Emotion scoring was never built.** The plan was to run `emotion2vec+ large` locally on
  3-second windows and pass the peaks to the prompt as hints. Hume's API has shut down.

## Edit Styles

- **A style is one whole look**: set, type, graphics and where the speaker stands. In AI Video
  Library, where Editorial Grid comes from, that is a "theme" and one graphic is an
  "animation". The user picks a style; the AI only picks which graphic goes where and its words.
- **Redrawn in Remotion instead of shipping the library's GSAP pages.** GSAP's licence limits
  use in some no-code animation tools, and one renderer keeps preview and export the same.
- **Graphics are data** (`framing.look.moments`), so a word can be fixed without a new AI run.
- **The speaker's shadow and grade are in the cut-out file.** As CSS filters they took 60% of
  the export time (795 ms a frame before, 237 ms after).
- **The cut-out model sees a square around the speaker.** On the whole wide picture it left
  pieces of the chair behind.
- **Amber Studio, Teal Dusk, Crimson Noir and Marigold keep the speaker's own room**, blurred and
  moving with them: a wall that stood still while they moved showed their chair without them.
- **The style's light is in the cut-out and the room file**, so a finished project keeps its style;
  another style is a new run.
- **Every second short headline stands behind the speaker's head** in those four. Which ones is
  saved per graphic, so deleting one doesn't move the others.
- **A figure is only shown when it was said.** The code turns any other into a headline.

## Podcast trailer

Lessons from comparing our output with three real *Diary of a CEO* intros:

- A trailer must read as one coherent script. Moments are complete thoughts of about 3 to
  10 seconds, and an answer directly follows its question.
- The hook is one shocking line that needs no setup, never a statement of the topic.
- The identity card needs a real achievement or stakes. No card beats "to my right is X".
- Exactly one line is cut off: the last. It must withhold the payoff, not resolve it.

Tried and dropped:

| Approach | Result |
|---|---|
| Montage of 2-4 second fragments | Word salad |
| Only asking for longer clips (5-14 s) | Slower word salad; length follows from coherence |
| Best of 3 with an AI judge | The judge shared the model's bias: same bad opening and ending every run |
| `gemini-3-flash-preview` | Better hooks, but ran 79-98 s against a 60 s target |

That single prompt was replaced in December 2026 (`trailer_story.py`), after the trailers still
felt slow and shapeless:

- **A third of each trailer was silence.** In three September runs, 15-23 of 66-71 seconds were
  gaps between words. Every pause over 0.25 s, "um" and stutter is now cut out, so a moment is a
  few back-to-back pieces.
- **Three short AI jobs instead of one long prompt:** read the episode and mark candidate lines,
  write the cut, then check it as an editor would. The code lists which rules a cut breaks (order
  of voices, half sentences, ads, repeats, ending, length) and the check fixes them.
- **Host and guest come from what people say**, with speaker labels only as a hint. Picking the
  guest by talk time or by title alone gave the wrong person.
- **The title sets a trailer's subject, not its first line.** In five real DOAC
  trailers only one opens on its title; the title's or thumbnail's promise comes
  up later, most often in the second half, and is left unanswered.
- **Several trailers per episode, one reading.** The first try is often not the best, so the
  app makes up to three, each on a different angle. The episode is read once and only the
  writing and checking repeat, so three cost a bit over twice one, not three times.
- **Prompt examples are made up.** Lines from a real episode leaked into other trailers.
- Building the trailer slot by slot in code (branch `claude/project-thread-mxt07l`) was about
  2,000 lines tuned to one episode, and was not merged.

A music bed under the dialogue was planned, but the owner does not want music.

## Export speed: browser rendering (August 2026, dropped)

We tried exporting in the browser with WebGPU/WebCodecs, as Recordly does. It was reverted:
no speed-up was noticed, and no valid benchmark, visual comparison, Intel Mac test or
Windows test was completed. The test build also never set the flag that turned the fast path
on, so the idea is unproven rather than disproved.

Before trying again:

1. Measure the same clip from the export click to the finished file, with decoding, drawing
   and encoding timed separately.
2. Compare pictures and sound with server exports, including captions and effects.
3. Test Apple silicon, Intel Mac and Windows.
4. Keep the server renderer as the automatic fallback.

Stop every development process on ports 8000 and 3100 before testing the installed app. It
attaches to whatever backend is already running, and both share one data folder.

## Performance goals

- The app must run on a normal 8-16 GB laptop with no graphics card. Defaults suit laptops;
  servers raise the limits through the settings in `.env.example`.
- Performance changes need before and after numbers on the same video.
- Not goals: rewriting in another language, requiring a cloud GPU, dropping Remotion.
- Open: hardware encoding outside macOS (NVENC, Quick Sync, AMF), and an install without
  PyTorch for people who never use the YOLO fallback.

## Skipped on purpose

AI upscaling, searching across an archive, an autonomous editing agent, team accounts and
SSO, and an Android app. Wrong scale for this product; revisit only if asked.

## Not built yet

**Voiceover and AI hook.** Type a script, pick a voice, generate the speech, and add it as
an entry in the framing's `audio[]` track. Reuse the existing volume and ducking sliders.
Open question: which speech service to use.

**XML export for Premiere and DaVinci.** Write an FCP7-style XML that points at the clip's
source and the kept ranges, plus an SRT for captions. Animated captions go out as a baked
overlay, because editing programs cannot reproduce them.

**Smaller ideas:** censoring swear words (mute the sound, mask the caption, reversible),
brand templates (logo, fonts, caption style), and a custom thumbnail per clip.

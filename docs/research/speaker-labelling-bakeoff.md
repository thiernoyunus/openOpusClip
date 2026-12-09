# Who said which sentence? Speaker-labelling test (Dec 2026)

**Recommendation: use the Earshot-style approach.** Give each transcript sentence a WeSpeaker voice fingerprint, then sort the fingerprints into the number of people on the show. It was exactly as accurate as pyannote on our podcast, about 4–5 times faster, needs a 26 MB file instead of a ~1 GB install, and needs no account or login.

**The catch:** pyannote got there on its own, with no help. WeSpeaker run exactly as Earshot does it scored only 81%. It matched pyannote only after I added a tidy-up step (two rules I tuned on this one episode), or told it the number of people. If 3–4-person panels matter, test them before choosing; pyannote's no-tuning result is safer there.

The app itself was not changed. Tested on one real episode only (see "Limits").

## What the app does today

- Speaker labels come **only from Soniox**, the paid online transcriber (`transcription.py`, `enable_speaker_diarization`). The trailer prompt uses them to tell host from guest (`main.py`, `_trailer_speaker_context`).
- When you transcribe **on your own Mac** (Whisper or Cohere Transcribe), clips get **no speaker labels at all**. The comment in `transcription.py` mentions "the app's own speaker step", but that step doesn't exist.
- I found no code or notes saying which other speaker tool was tried before. A sibling project looked at pyannote / WhisperX (too slow) and sherpa-onnx, but nothing was built.
- Soniox was **not tested** here (no key was supplied).

## The test

- **Episode:** "Cybersecurity 2027 – Why Business Owners Can't Afford to Ignore Cyberattacks" (82 min, 2 people on a video call).
- **Transcript:** Whisper (small model) on this Mac, cut into 620 sentences. The transcriber only decides where sentences start and end. Who said them is a separate step.
- **Answer key:** 62 sentences in three 2-minute stretches (11:00, 25:00, and 42:30, the stretch with the most quick replies). Drafted from the words and lip movement in the video, then confirmed by ear.
- **Score:** % of answer-key sentences given to the right person.

## Results

| Method | Right | Time for the 82-min episode | Setup | License |
|---|---|---|---|---|
| **Earshot-style, told "2 people"** (WeSpeaker fingerprint per sentence, grouped into 2) | **93.5%** (58/62) | **~80 s** (processor only) | 26 MB file; `onnxruntime` + `torch` are already in the app | CC-BY-4.0 (credit WeSpeaker) |
| Earshot-style, **not told**, with a tidy-up step (voices built from 2s+ sentences; any "voice" with under 5% of them thrown away as scraps) | **93.5%** (found 2 people) | ~80 s | same | same |
| Earshot-style, exactly as Earshot does it (match each sentence to the closest known voice, cut-off 0.42) | 81% | ~80 s | same | same |
| pyannote community-1, told "2 people" | **93.5%** (58/62) | ~6.6 min | ~1 GB extra install; Hugging Face account, accept terms, token | CC-BY-4.0 |
| pyannote community-1, not told | 93.5% (found 2 people on its own) | ~5.8 min | same | same |
| Soniox (what the app uses now) | not tested | — | paid, audio uploaded | — |

The whole transcript took another 6 minutes with Whisper. That cost is the same for every method.

### What the numbers mean

- **Both winners missed the same 4 sentences.** One "Yep" that Whisper gave zero length, two quick replies at 11:03 ("Yep", "So the exact image and likeness"), and a line at 11:45 where the host and guest talk over each other. Since two very different tools agree on these, they're the hard cases, and maybe slight answer-key mistakes.
- **Across all 620 sentences, the two winners agree on 603 (97%).** Where they disagree it's mostly the host's short questions ("How do they get in?", "But how do they get into software?"). Those sound like the host, which is what WeSpeaker said; pyannote gave them to the guest.
- **Earshot's own matching rule invented 37 "voices"** for a 2-person show. Most were scraps: two big groups held 565 of 620 sentences. Two fixes each reached 93.5%: telling it the number of people, or the tidy-up step (throw away scraps, then give every sentence to the closest real voice). The tidy-up's two numbers (2 seconds, 5%) were picked on this episode. In a panel, someone who talks under 5% of the time would wrongly be merged into another person.
- **pyannote needed none of this help.** Not told the head-count, it still found exactly 2 people and scored 93.5%.
- **One trick mattered a lot.** Build the voices only from sentences of 2+ seconds, then give every sentence (short ones included) to the closest voice. Without it, the "2 people" version scored only 73%, because one of its two groups was a pile of short junk.

## Where every method fails

- **One-word replies** ("Yep", "Right?", "Okay?"): under about 1 second there isn't enough voice to recognise anyone.
- **Talking over each other:** a sentence that holds both people's words gets one label. Whisper often glues an answer and the next question into one "sentence" (e.g. 26:46, where the guest finishes and the host asks "So when you say vulnerability…"). A word-level fix would need a tool that splits mid-sentence (pyannote can; Earshot-style can't).
- **Screen-share stretches** don't hurt audio methods, but they do hide faces from any video-based check.

## Limits of this test

- One episode, 2 people, clean remote-call audio. **3–4-person panels are untested.** With more people, knowing the head-count matters even more, and Earshot's own matching rule would likely do worse.
- The answer key covers 62 sentences, so one sentence is worth about 1.6 points.
- Speeds are from an M1 Pro (16 GB) under heavy memory pressure. WeSpeaker ran on the processor only, so it could get faster.

## If we adopt it (later, not done here)

1. After transcription (Whisper or Cohere), fingerprint each sentence with `voxceleb_resnet34_LM.onnx` (Wespeaker on Hugging Face, no login).
2. Group into N people. N comes from the user ("How many speakers?"), with the tidy-up step as the backup when they don't say.
3. Write `speaker` onto the words, the same field Soniox fills, so the trailer prompt works for local transcripts too.
4. Credit WeSpeaker (CC-BY-4.0) in the app's notices.

## Reproduce

Files live in `output/diar_bakeoff/` (ignored by git). The script is `scripts/diarization_bakeoff.py`; run it with `--demo` for a quick self-check.

```bash
uv venv --python 3.12 output/diar_bakeoff/pyenv
VIRTUAL_ENV=output/diar_bakeoff/pyenv uv pip install "pyannote.audio>=4" onnxruntime soundfile scipy
output/diar_bakeoff/pyenv/bin/python -I scripts/diarization_bakeoff.py --wav cyber.wav --whisper cyber.whisper.json --key cyber.key.json --onnx voxceleb_resnet34_LM.onnx --speakers 2 --methods earshot,earshot-auto,earshot-k,pyannote
```

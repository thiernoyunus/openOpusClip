import sys
def torch_part():
    import torch
    x = torch.rand(1500, 1500); print("torch", torch.__version__, float((x @ x).sum()) > 0, float(torch.nn.functional.conv1d(torch.rand(8, 64, 4000), torch.rand(64, 64, 9)).sum()) > 0, flush=True)
def whisper_part():
    from faster_whisper import WhisperModel
    segs, _ = WhisperModel("tiny", device="cpu", compute_type="int8").transcribe("/tmp/a.aiff")
    print("whisper", [s.text for s in segs], flush=True)
parts = [torch_part, whisper_part]
for p in parts if sys.argv[1] == "torch" else parts[::-1]: p()

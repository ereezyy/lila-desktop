# whisper_stt.py — local STT via faster-whisper (offline). Prints transcript to stdout.
# usage: python whisper_stt.py <wav_path> [model]   (default model: base)
import sys, os

def main():
    if len(sys.argv) < 2:
        sys.stderr.write('usage: whisper_stt.py <wav_path> [model]\n'); sys.exit(2)
    wav = sys.argv[1]
    model = sys.argv[2] if len(sys.argv) > 2 else 'base'
    if not os.path.exists(wav):
        sys.exit(1)
    try:
        from faster_whisper import WhisperModel
        try:
            m = WhisperModel(model, device='cuda', compute_type='float16')
        except Exception:
            m = WhisperModel(model, device='cpu', compute_type='int8')
        segments, _info = m.transcribe(wav, vad_filter=True, beam_size=1)
        text = ' '.join(s.text for s in segments).strip()
        sys.stdout.write(text)
    except Exception as e:
        sys.stderr.write(str(e)); sys.exit(1)

if __name__ == '__main__':
    main()

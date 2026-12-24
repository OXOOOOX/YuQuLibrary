"""Offline episode transcription: 30-second committed cores, genuine word timestamps."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
import unicodedata

from runner import model_identity
from parent_pipe import ParentPipe, ParentPipeError
from sentence_segments import restore_surface, semantic_groups, ends_sentence

CORE_MS = 30_000
CONTEXT_MS = 5_000
MAX_DURATION_MS = 12 * 3_600_000
MAX_BYTES = 1024 ** 3
PCM_BYTES_PER_MS = 16 * 2
PIPELINE = 'yuqu-qwen3-episode-v2'
SEMANTIC_PIPELINE = 'yuqu-qwen3-episode-v3'
TITLE_CONTEXT_POLICY = 'title-context-v1'
MAX_TITLE_CHARS = 300


class EpisodeError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def emit(value):
    print(json.dumps(value, ensure_ascii=False, separators=(',', ':')), flush=True)


def read_context_title(path):
    try:
        with Path(path).open('rb') as stream:
            data = stream.read(4 * MAX_TITLE_CHARS + 1)
        title = data.decode('utf-8')
    except (OSError, UnicodeError):
        raise EpisodeError('CONTEXT_TITLE_INVALID') from None
    if (not 1 <= len(title) <= MAX_TITLE_CHARS or title != title.strip() or
            any(unicodedata.category(c) in ('Cc', 'Cf', 'Zl', 'Zp') for c in title) or
            '<' in title or '>' in title):
        raise EpisodeError('CONTEXT_TITLE_INVALID')
    return title


def title_prompt(title):
    return f'本期节目标题：{title}\n只按原声转写，听到对应的人名、作品名或术语时参考标题中的写法。'


def identity(manifest, semantic=False, context_title=None):
    asr = model_identity(manifest, 'asr', 'Qwen/Qwen3-ASR-0.6B-hf')
    aligner = model_identity(manifest, 'aligner', 'Qwen/Qwen3-ForcedAligner-0.6B-hf')
    if asr['revision'] == 'unrecorded' or aligner['revision'] == 'unrecorded':
        raise EpisodeError('MODEL_MANIFEST_INVALID')
    pipeline = SEMANTIC_PIPELINE if semantic else PIPELINE
    fingerprint_parts = [pipeline, asr['revision'], aligner['revision']]
    context = {}
    if context_title is not None:
        if not semantic:
            raise EpisodeError('CONTEXT_TITLE_INVALID')
        digest = hashlib.sha256(context_title.encode('utf-8')).hexdigest()
        fingerprint_parts.extend([TITLE_CONTEXT_POLICY, digest])
        context['contextTitleSha256'] = digest
    fingerprint = hashlib.sha256(json.dumps(fingerprint_parts, separators=(',', ':')).encode()).hexdigest()
    return {'id': asr['id'], 'revision': 'sha256:' + fingerprint,
        'pipeline': pipeline, 'asr': asr, 'aligner': aligner, **context}


def verify_models(manifest, paths):
    for key, directory in paths.items():
        root = Path(directory).resolve(strict=True)
        entry = manifest.get(key, {})
        files = entry.get('files', [])
        if not files:
            raise EpisodeError('MODEL_MANIFEST_INVALID')
        for item in files:
            path = (root / item['Path']).resolve(strict=True)
            if not path.is_relative_to(root) or not path.is_file():
                raise EpisodeError('MODEL_MANIFEST_INVALID')
            with path.open('rb') as stream:
                digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            if digest != item['Sha256']:
                raise EpisodeError('MODEL_CHECKSUM_MISMATCH')


def select_core_words(words, window_start_ms, core_start_ms, core_end_ms, actual_duration_ms,
                      media_duration_ms=None, preserve_text=False):
    """Assign overlap by a real word's midpoint; never estimate timing from text length."""
    media_duration_ms = actual_duration_ms if media_duration_ms is None else media_duration_ms
    final_core = core_end_ms == media_duration_ms
    stored_end_ms = min(actual_duration_ms, media_duration_ms)
    selected = []
    previous = -1
    for word in words:
        raw_start, raw_end = word['start_time'], word['end_time']
        if not isinstance(raw_start, (int, float)) or not isinstance(raw_end, (int, float)):
            raise EpisodeError('ALIGNMENT_INVALID')
        if not math.isfinite(raw_start) or not math.isfinite(raw_end):
            raise EpisodeError('ALIGNMENT_INVALID')
        start = window_start_ms + round(raw_start * 1000)
        end = window_start_ms + round(raw_end * 1000)
        if start < previous or end < start:
            raise EpisodeError('ALIGNMENT_INVALID')
        previous = end
        if final_core and end > actual_duration_ms + 100:
            # At the real episode end there is no following core to own a cut word.
            raise EpisodeError('ALIGNMENT_INVALID')
        midpoint = (start + end) / 2
        if midpoint < core_start_ms or (not final_core and midpoint >= core_end_ms):
            # The contextual window may end mid-word; it does not own that word.
            continue
        if start < 0 or end > actual_duration_ms + 100:
            raise EpisodeError('ALIGNMENT_INVALID')
        # Validate against decoded audio first; storage remains within media bounds.
        unclipped_start, unclipped_end = start, end
        start, end = min(start, stored_end_ms), min(end, stored_end_ms)
        text = word.get('surface', word['text']) if preserve_text else word['text']
        if not isinstance(text, str) or not text.strip() or len(text) > 2000:
            raise EpisodeError('ALIGNMENT_INVALID')
        # A real zero-length alignment is an uncertain point, not a missing word.
        # Keep its text in v3 without inventing a duration. Do not resurrect words
        # wholly beyond the media tail that merely became zero after clipping.
        if end <= start and not (preserve_text and unclipped_start == unclipped_end and unclipped_start <= stored_end_ms):
            continue
        selected.append({'startMs': start, 'endMs': end, 'text': text})
    return selected


def semantic_segments(raw_words, text, window_start_ms, start_ms, end_ms, actual_ms, media_ms):
    try:
        surfaced = restore_surface(raw_words, text)
    except ValueError as error:
        raise EpisodeError('TEXT_ALIGNMENT_MISMATCH') from error
    words = select_core_words(surfaced, window_start_ms, start_ms, end_ms, actual_ms, media_ms, True)
    continues, join_with_space = False, False
    if start_ms > 0 and words:
        first = words[0]
        for index, word in enumerate(surfaced):
            if (window_start_ms + round(word['start_time'] * 1000) == first['startMs'] and
                    word['surface'] == first['text']):
                if index:
                    previous = surfaced[index - 1]
                    gap = round((word['start_time'] - previous['end_time']) * 1000)
                    continues = gap < 800 and not ends_sentence(previous['surface'], word['surface'])
                    join_with_space = previous['surface'][-1:].isspace() or word['surface'][:1].isspace()
                break
    return words, semantic_groups(words, continues, join_with_space)


def join_words(words):
    """Readable CJK/Latin joining; output is based on aligner tokens, without invented punctuation."""
    result = ''
    for word in words:
        text = word['text']
        if result and text:
            left, right = result[-1], text[0]
            cjk_left = unicodedata.east_asian_width(left) in ('W', 'F')
            cjk_right = unicodedata.east_asian_width(right) in ('W', 'F')
            if not cjk_left and not cjk_right:
                result += ' '
        result += text
    return result


def group_words(words):
    groups, current = [], []
    for word in words:
        if current and (word['startMs'] - current[-1]['endMs'] >= 800 or
                        word['endMs'] - current[0]['startMs'] > 8000 or
                        sum(len(item['text']) for item in current) + len(word['text']) > 160):
            groups.append({'startMs': current[0]['startMs'], 'endMs': current[-1]['endMs'],
                'text': join_words(current)})
            current = []
        current.append(word)
    if current:
        groups.append({'startMs': current[0]['startMs'], 'endMs': current[-1]['endMs'],
            'text': join_words(current)})
    return groups


def parse_transcription(processor, generated, recovering):
    if recovering:
        raw = processor.decode(generated, skip_special_tokens=True)[0]
        parsed = processor.parse_output(raw)
    else:
        parsed = processor.decode(generated, return_format='parsed')[0]
    text = parsed['transcription'].strip()
    if recovering:
        # Qwen's parser can silently collapse the same runaway repetition on a retry.
        _, marker, original = raw.partition('<asr_text>')
        if marker and original.strip() != text:
            raise EpisodeError('TRANSCRIPT_TRUNCATED')
        if any(len(match[0]) >= 48 for match in re.finditer(r'(.{1,40}?)\1{7,}', text, re.DOTALL)):
            raise EpisodeError('TRANSCRIPT_TRUNCATED')
    language = parsed.get('language')
    if text and not language:
        raise EpisodeError('LANGUAGE_UNAVAILABLE')
    return text, language


def recognize_text(wave, generate):
    """Only split runaway windows. Align the recovered text once on the original audio."""
    split_count = 0
    def visit(part, depth):
        nonlocal split_count
        seconds = len(part) / 16000
        # A runaway on a short retry need not consume another 1024 tokens.
        budget = 1024 if depth == 0 else min(1024, max(64, math.ceil(24 * seconds) + 32))
        if depth and not any(abs(float(sample)) >= 0.00001 for sample in part):
            return []
        try:
            text, language = generate(part, budget, recovering=depth > 0)
            return [(text, language, len(part))]
        except EpisodeError as error:
            if error.code != 'TRANSCRIPT_TRUNCATED' or depth >= 4 or seconds < 2:
                raise
        # Split near the midpoint at the quietest 40 ms, preferring the
        # midpoint on ties. Both children partition the actual samples exactly.
        middle = len(part) // 2
        radius = min(12000, len(part) // 8)
        candidates = range(middle - radius, middle + radius + 1, 320)
        def score(frame):
            block = part[frame - 320:frame + 320]
            return sum(float(sample) ** 2 for sample in block), abs(frame - middle)
        split = min(candidates, key=score)
        split_count += 1
        return visit(part[:split], depth + 1) + visit(part[split:], depth + 1)

    parts = visit(wave, 0)
    if len(parts) == 1:
        return parts[0][0], parts[0][1], split_count
    combined = ''
    language_frames = {}
    for text, language, frames in parts:
        if not text:
            continue
        if (combined and unicodedata.east_asian_width(combined[-1]) not in ('W', 'F')
                and unicodedata.east_asian_width(text[0]) not in ('W', 'F')
                and text[0].isalnum() and (combined[-1].isalnum() or combined[-1] in '.!?,;:')
                and not (text[0].isdigit() and re.search(r'\d\.$', combined))):
            combined += ' '
        combined += text
        language_frames[language] = language_frames.get(language, 0) + frames
    return combined, max(language_frames, key=language_frames.get, default=None), split_count


class Recognizer:
    def __init__(self, args, context_title=None):
        began = time.perf_counter()
        import torch
        from transformers import AutoProcessor, AutoModelForMultimodalLM, AutoModelForTokenClassification
        from transformers.utils import logging
        logging.set_verbosity_error()
        logging.disable_progress_bar()
        self.torch = torch
        if not torch.cuda.is_available():
            raise EpisodeError('CUDA_UNAVAILABLE')
        self.device, self.dtype = 'cuda', torch.bfloat16
        self.prompt = title_prompt(context_title) if context_title is not None else None
        torch.set_num_threads(4)
        local = {'local_files_only': True, 'trust_remote_code': False}
        self.asr_processor = AutoProcessor.from_pretrained(args.model_path, **local)
        self.asr = AutoModelForMultimodalLM.from_pretrained(args.model_path, dtype=self.dtype,
            attn_implementation='sdpa', **local).to(self.device).eval()
        self.aligner_processor = AutoProcessor.from_pretrained(args.aligner_path, **local)
        self.aligner = AutoModelForTokenClassification.from_pretrained(args.aligner_path,
            dtype=self.dtype, attn_implementation='sdpa', **local).to(self.device).eval()
        torch.cuda.synchronize()
        torch.cuda.reset_peak_memory_stats()
        self.load_seconds = time.perf_counter() - began
        self.diagnostic = None

    def generate(self, wave, budget, *, recovering):
        inputs = self.asr_processor.apply_transcription_request(audio=wave, language=None,
            processor_kwargs={'audio_kwargs': {'sampling_rate': 16000}},
            **({'prompt': self.prompt} if self.prompt is not None else {})).to(self.device, self.dtype)
        with self.torch.inference_mode():
            generated = self.asr.generate(**inputs, max_new_tokens=budget, do_sample=False)
        generated = generated[:, inputs['input_ids'].shape[1]:]
        if generated.shape[1] >= budget:
            raise EpisodeError('TRANSCRIPT_TRUNCATED')
        return parse_transcription(self.asr_processor, generated, recovering)

    def recognize(self, wave):
        self.torch.cuda.synchronize()
        began = time.perf_counter()
        text, language, split_count = recognize_text(wave, self.generate)
        self.torch.cuda.synchronize()
        recognition_seconds = time.perf_counter() - began
        self.diagnostic = {'text': text, 'language': language, 'alignedWords': [],
            'recognitionSeconds': recognition_seconds, 'alignmentSeconds': 0}
        if split_count:
            self.diagnostic['splitCount'] = split_count
        if not text:
            return [], language
        began = time.perf_counter()
        aligned_inputs, word_lists = self.aligner_processor.prepare_forced_aligner_inputs(
            audio=wave, transcript=text, language=language,
            processor_kwargs={'audio_kwargs': {'sampling_rate': 16000}})
        aligned_inputs = aligned_inputs.to(self.device, self.dtype)
        with self.torch.inference_mode():
            aligned = self.aligner(**aligned_inputs)
        words = self.aligner_processor.decode_forced_alignment(logits=aligned.logits,
            input_ids=aligned_inputs['input_ids'], word_lists=word_lists,
            timestamp_token_id=self.aligner.config.timestamp_token_id)[0]
        self.torch.cuda.synchronize()
        self.diagnostic.update(alignedWords=words, alignmentSeconds=time.perf_counter() - began,
            loadSeconds=self.load_seconds,
            peakAllocatedGpuBytes=self.torch.cuda.max_memory_allocated(),
            peakReservedGpuBytes=self.torch.cuda.max_memory_reserved())
        return words, language


def decoder_command(args):
    return [str(Path(args.ffmpeg_path).resolve(strict=True)), '-hide_banner', '-loglevel', 'error',
        '-nostdin', '-threads', '2', '-protocol_whitelist', 'file,pipe',
        '-i', str(Path(args.audio).resolve(strict=True)), '-map', '0:a:0', '-vn', '-sn', '-dn',
        '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le',
        '-t', str(args.duration_ms / 1000 + 1), 'pipe:1']


def measure_pcm(command, parent, duration_ms):
    # Verify decoded sample count before any durable chunk, even on resume.
    # A bounded first pass avoids storing up to 1.29 GiB of temporary PCM.
    size = 0
    with parent.decoder(command, stdout=subprocess.PIPE) as decoder:
        timeout = threading.Timer(600, decoder.kill)
        timeout.start()
        try:
            for block in iter(lambda: decoder.stdout.read(256 * 1024), b''):
                size += len(block)
                if size > (duration_ms + 251) * PCM_BYTES_PER_MS:
                    raise EpisodeError('AUDIO_DURATION_MISMATCH')
            result = decoder.wait()
            if not timeout.is_alive():
                raise EpisodeError('DECODE_TIMEOUT')
            if result != 0:
                raise EpisodeError('DECODE_FAILED')
        finally:
            timeout.cancel()
    actual_duration_ms = round(size / PCM_BYTES_PER_MS)
    if not size or size % 2 or abs(actual_duration_ms - duration_ms) > 250:
        raise EpisodeError('AUDIO_DURATION_MISMATCH')
    return size, actual_duration_ms


def pcm_windows(stream, resume_ms, duration_ms, pcm_bytes, actual_duration_ms):
    # Decode continuously from sample zero. Seeking compressed inputs can shift
    # priming or resampling by a few samples at each independent boundary.
    position = 0
    buffer = b''
    for start_ms in range(resume_ms, duration_ms, CORE_MS):
        end_ms = min(start_ms + CORE_MS, duration_ms)
        window_start_ms = max(0, start_ms - CONTEXT_MS)
        window_end_ms = min(actual_duration_ms, end_ms + CONTEXT_MS)
        first = window_start_ms * PCM_BYTES_PER_MS
        last = min(pcm_bytes, window_end_ms * PCM_BYTES_PER_MS)
        while position < first:
            block = stream.read(min(256 * 1024, first - position))
            if not block:
                raise EpisodeError('AUDIO_DECODE_INVALID')
            position += len(block)
        overlap = position - first
        retained = buffer[-overlap:] if overlap else b''
        buffer = retained + stream.read(last - position)
        if len(buffer) != last - first:
            raise EpisodeError('AUDIO_DECODE_INVALID')
        position = last
        if end_ms == duration_ms:
            # A rounded millisecond may leave a few final samples unused.
            if len(stream.read(pcm_bytes - position + 1)) != pcm_bytes - position:
                raise EpisodeError('AUDIO_DECODE_INVALID')
        yield start_ms, end_ms, window_start_ms, buffer


def run(args, parent):
    os.environ.update(HF_HUB_OFFLINE='1', HF_HUB_DISABLE_IMPLICIT_TOKEN='1',
        HF_HUB_DISABLE_PROGRESS_BARS='1', TOKENIZERS_PARALLELISM='false')
    if not 0 < args.duration_ms <= MAX_DURATION_MS:
        raise EpisodeError('AUDIO_LIMIT')
    if not 0 <= args.resume_ms <= args.duration_ms or (args.resume_ms != args.duration_ms and args.resume_ms % CORE_MS):
        raise EpisodeError('RESUME_INVALID')
    source = Path(args.audio).resolve(strict=True)
    if not source.is_file() or not 0 < source.stat().st_size <= MAX_BYTES:
        raise EpisodeError('AUDIO_LIMIT')
    manifest = json.loads(Path(args.manifest).read_text('utf-8'))
    semantic = args.pipeline == 'semantic-v3'
    context_title = read_context_title(args.context_title_file) if args.context_title_file else None
    model = identity(manifest, semantic, context_title)
    verify_models(manifest, {'asr': args.model_path, 'aligner': args.aligner_path})
    diagnostic_path = Path(args.diagnostics).resolve() if args.diagnostics else None
    if diagnostic_path:
        # Explicit local diagnostics only: never send raw text to the worker API/log.
        with diagnostic_path.open('x', encoding='utf-8'):
            pass
    import numpy as np
    command = decoder_command(args)
    pcm_bytes, actual_duration_ms = measure_pcm(command, parent, args.duration_ms)
    recognizer = None
    if args.resume_ms < args.duration_ms:
        with parent.decoder(command, stdout=subprocess.PIPE) as decoder:
            for start_ms, end_ms, window_start_ms, pcm in pcm_windows(
                    decoder.stdout, args.resume_ms, args.duration_ms, pcm_bytes, actual_duration_ms):
                if end_ms == args.duration_ms and decoder.wait() != 0:
                    raise EpisodeError('DECODE_FAILED')
                wave = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768.0
                if not len(wave) or not np.isfinite(wave).all():
                    raise EpisodeError('AUDIO_DECODE_INVALID')
                # Only nearly digital silence is skipped; this is not speech detection.
                silent = bool(np.max(np.abs(wave)) < 0.00001)
                if silent:
                    raw_words, language = [], None
                else:
                    if recognizer is None:
                        if args.notify_first_speech:
                            emit({'type': 'firstSpeech'})
                        recognizer = Recognizer(args, context_title)
                    raw_words, language = recognizer.recognize(wave)
                if semantic:
                    words, segments = semantic_segments(raw_words,
                        recognizer.diagnostic['text'] if not silent else '',
                        window_start_ms, start_ms, end_ms, actual_duration_ms, args.duration_ms)
                else:
                    words = select_core_words(raw_words, window_start_ms, start_ms, end_ms,
                        actual_duration_ms, args.duration_ms)
                    segments = group_words(words)
                if diagnostic_path:
                    record = {'index': start_ms // CORE_MS, 'windowStartMs': window_start_ms,
                        'coreStartMs': start_ms, 'coreEndMs': end_ms, 'actualDurationMs': actual_duration_ms,
                        'recognition': recognizer.diagnostic if not silent else None,
                        'selectedWords': words, 'segments': segments, 'model': model}
                    with diagnostic_path.open('a', encoding='utf-8') as stream:
                        stream.write(json.dumps(record, ensure_ascii=False) + '\n')
                emit({'type': 'chunk', 'index': start_ms // CORE_MS, 'startMs': start_ms,
                    'endMs': end_ms, 'actualDurationMs': actual_duration_ms,
                    'segments': segments, 'words': words, 'model': model,
                    'language': language or 'unknown', 'silence': silent,
                    **({'splitCount': recognizer.diagnostic['splitCount']}
                       if not silent and 'splitCount' in recognizer.diagnostic else {})})
                # No next chunk is started until the durable database commit is acknowledged.
                parent.expect('continue')
    emit({'type': 'done', 'durationMs': args.duration_ms, 'actualDurationMs': actual_duration_ms,
        'model': model})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ('audio', 'model-path', 'aligner-path', 'manifest', 'ffmpeg-path'):
        parser.add_argument('--' + flag, required=True)
    parser.add_argument('--duration-ms', required=True, type=int)
    parser.add_argument('--resume-ms', default=0, type=int)
    parser.add_argument('--work-dir', help='Parent-owned temporary directory for supervised cleanup.')
    parser.add_argument('--diagnostics', help='Explicit new local JSONL file; contains recognized text.')
    parser.add_argument('--notify-first-speech', action='store_true',
                        help='Notify the parent when the first non-silent window starts model loading.')
    parser.add_argument('--context-title-file', help='UTF-8 file containing the frozen episode title for semantic-v3.')
    parser.add_argument('--pipeline', choices=['legacy-v2', 'semantic-v3'], default='legacy-v2')
    args = parser.parse_args()
    try:
        with ParentPipe() as parent:
            # The Node parent durably records our PID before permitting any
            # decoding, model verification, imports, or GPU allocation.
            parent.expect('start')
            run(args, parent)
        return 0
    except (EpisodeError, ParentPipeError) as error:
        print(json.dumps({'code': error.code if isinstance(error, EpisodeError) else 'ACK_REQUIRED'}), file=sys.stderr, flush=True)
        return 1
    except Exception as error:
        # Avoid source paths, model output, credentials, or raw decoder messages in logs.
        code = 'GPU_OUT_OF_MEMORY' if type(error).__name__ == 'OutOfMemoryError' else 'TRANSCRIPTION_FAILED'
        print(json.dumps({'code': code, 'errorType': type(error).__name__}), file=sys.stderr, flush=True)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

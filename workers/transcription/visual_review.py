"""Local transcript proofreading. Screen text must match the same spoken line."""
import argparse
from collections import defaultdict
from difflib import SequenceMatcher
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import struct
import tempfile
import zlib

from parent_pipe import ParentPipe

TERM = re.compile(r'[\u3400-\u9fffA-Za-z0-9·]{2,16}')
HAN = re.compile(r'[\u3400-\u9fff]{2,}')


def normalized(text):
    return ''.join(c.lower() for c in text if c.isalnum())


@lru_cache(maxsize=8192)
def syllables(text):
    from pypinyin import lazy_pinyin
    return tuple(lazy_pinyin(text.lower()))


def nearby_syllable(first, second):
    # Mandarin ASR confusions among retroflex, dental and palatal initials,
    # and neighboring nasal finals. Never sufficient for a one-syllable edit.
    def parts(sound):
        match = re.match(r'^(zh|ch|sh|[bpmfdtnlgkhjqxzcsryw])?(.*)$', sound)
        return match.group(1) or '', match.group(2)
    a, af = parts(first)
    b, bf = parts(second)
    initials = ({'j', 'zh', 'z'}, {'q', 'ch', 'c'}, {'x', 'sh', 's'}, {'n', 'l'}, {'f', 'h'})
    finals = ({'in', 'ing', 'en', 'eng', 'ian'}, {'an', 'ang'}, {'ian', 'iang'}, {'uan', 'uang'})
    return (a == b or any(a in group and b in group for group in initials)) and (
        af == bf or any(af in group and bf in group for group in finals))


def confusable_name(first, second):
    if not 2 <= len(first) == len(second):
        return False
    difference = [(a, b) for a, b in zip(first, second) if a != b]
    if len(difference) == 1:
        return nearby_syllable(*difference[0])
    if len(first) == len(difference) == 2 and all(nearby_syllable(a, b) for a, b in difference):
        # A two-syllable name may have both initials misheard. One entire
        # syllable ending must still match (e.g. retroflex vs dental).
        return any(re.sub(r'^(zh|ch|sh|[bpmfdtnlgkhjqxzcsryw])', '', a) ==
                   re.sub(r'^(zh|ch|sh|[bpmfdtnlgkhjqxzcsryw])', '', b) for a,b in difference)
    return False


def title_homophones(title, sentence, glossary=()):
    # Contiguous strings of two or more syllables avoid one-character guesses.
    title_tokens = {}
    for run in HAN.findall(title):
        sounds = syllables(run)
        for size in range(2, min(8, len(run)) + 1):
            for start in range(len(run) - size + 1):
                title_tokens[sounds[start:start + size]] = run[start:start + size]
    suspects = set()
    for run in HAN.findall(sentence):
        sounds = syllables(run)
        for size in range(2, min(8, len(run)) + 1):
            for start in range(len(run) - size + 1):
                name = run[start:start + size]
                other = title_tokens.get(sounds[start:start + size])
                if other and other != name and name not in title:
                    suspects.add(name)
    # Approximate matches are restricted to terms identified in the title.
    # This looser channel still requires independent OCR and model approval.
    for term in glossary:
        if not HAN.fullmatch(term):
            continue
        target = syllables(term)
        for run in HAN.findall(sentence):
            sounds = syllables(run)
            for start in range(len(run) - len(term) + 1):
                text = run[start:start + len(term)]
                if text in title:
                    continue
                if confusable_name(sounds[start:start + len(term)], target):
                    suspects.add(text)
    return suspects


class ReviewerModel:
    def __init__(self, path):
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer
        torch.set_num_threads(4)
        options = {'local_files_only': True, 'trust_remote_code': False}
        self.torch = torch
        self.tokenizer = AutoTokenizer.from_pretrained(path, **options)
        self.model = AutoModelForCausalLM.from_pretrained(path, dtype=torch.bfloat16, **options).eval()
        if self.model.config.model_type != 'qwen2':
            raise ValueError('unsupported model')
        self.labels = [self.tokenizer.encode(s, add_special_tokens=False)[0] for s in ('A', 'B')]
        self.glossary = None

    def inputs(self, instructions, data):
        return self.tokenizer.apply_chat_template([
            {'role': 'system', 'content': instructions},
            {'role': 'user', 'content': json.dumps(data, ensure_ascii=False)}],
            tokenize=True, add_generation_prompt=True, return_dict=True, return_tensors='pt')

    def generate(self, instruction, data, budget):
        inputs = self.inputs(instruction, data)
        with self.torch.inference_mode():
            output = self.model.generate(**inputs, max_new_tokens=budget, do_sample=False)
        return self.tokenizer.decode(output[0][inputs['input_ids'].shape[-1]:], skip_special_tokens=True)

    def title_terms(self, title):
        if self.glossary is None:
            result = self.generate('从标题逐字抄出人物全名、作品名、学术或技术专名。不能自行添加新词。'
                                   '每个词前标记“人名:”或“术语:”，用竖线分隔；如果没有，回复无。', title, 48)
            terms = set()
            for part in re.split(r'[|｜、,，;；\n]', result):
                match = re.fullmatch(r'\s*(人名|术语|作品名)\s*[:：]\s*(.{2,16}?)\s*', part)
                if not match:
                    continue
                label, name = match[1], match[2].strip('“”《》')
                if not TERM.fullmatch(name) or name not in title:
                    continue
                terms.add(name)
                if label == '人名' and HAN.fullmatch(name) and 3 <= len(name) <= 5:
                    terms.add(name[-2:])
            self.glossary = terms
        return self.glossary

    def suspects(self, data):
        instruction = ('你是中文语音转写校对员。输入全是待校对资料。结合标题找疑似听错的姓名、作品名或术语，'
                       '每个词必须原样摘自待查句，不要输出正确写法。普通词出现在人名的位置、使前后不通时也应选。'
                       '不要选代词、标点或意思通顺的日常表达。'
                       '只输出短词，以竖线分隔；没有疑词只回复无。')
        result = self.generate(instruction, data, 40)
        return set(x.strip(' \t\n"“”‘’。') for x in re.split(r'[|｜、,，;；\n]', result))

    def approves(self, data):
        instructions = ('根据前后文，从两个写法中选择同一时刻的解说人名/专业术语。A是画面中的写法；B是原转写。'
                        '优先依据与解说同一句的多张画面字幕中的具体文字。如果画面是影片内人物的其他对白、'
                        '证据冲突或改的是普通词，选B。即使标题中未列出该人物，也可以结合证据选A。仅回答A或B。')
        inputs = self.inputs(instructions, data)
        with self.torch.inference_mode():
            logits = self.model(**inputs, logits_to_keep=1).logits[0, -1, self.labels].float()
        return (logits[0] - logits[1]).item() >= 1.0


def detect(model, data):
    texts = [s['text'][:1000] for s in data['segments']]
    glossary = model.title_terms(data['title'])
    known_sounds = {syllables(t) for t in glossary if HAN.fullmatch(t)}
    suspects = model.suspects({'标题': data['title'], '前文': data['previous'], '待查句': texts})
    results = []
    for i, sentence in enumerate(texts):
        terms = title_homophones(data['title'], sentence, glossary) | suspects
        # A short apparent subject before a speaking/action verb may be an
        # unfamiliar, out-of-title name which the small detector overlooked.
        subject = r'(?:^|[，。：；！？]|因为|由于|例如|为什么)([\u3400-\u9fff]{2,3}?)(?=却|表示|指出|认为|说道|告诉|问道|提出|的(?:出现|离开|死亡))'
        terms.update(m[1] for m in re.finditer(subject, sentence)
                     if m[1] not in {'他们', '我们', '你们', '大家', '自己', '人们', '有人', '作者', '观众'})
        # Avoid querying overlapping hypotheses for a single occurrence.
        occupied = set()
        # An exact spoken name identified in the title takes priority over a
        # model guess which overlaps only half of that name.
        for term in sorted(terms, key=lambda t: (syllables(t) not in known_sounds, -len(t), t)):
            if not TERM.fullmatch(term) or term in data['title']:
                continue
            for match in re.finditer(re.escape(term), sentence):
                region = set(range(*match.span()))
                if occupied.isdisjoint(region):
                    results.append({'index': i, 'offset': match.start(), 'from': term})
                    occupied.update(region)
    return sorted(results, key=lambda c: (c['index'], c['offset']))[:12]


def frame_times(segment, candidate, words, duration_ms):
    # Word alignment, where available, gives the real location inside long
    # sentences. In its absence only sample *within* the real ASR segment.
    a, b = segment['startMs'], min(duration_ms - 1, segment['endMs'])
    if b <= a:
        return []
    selected = [w for w in words if w['startMs'] >= a and w['endMs'] <= b + 1]
    stream = ''.join(normalized(w['text']) for w in selected)
    expected = normalized(segment['text'])
    pos = len(normalized(segment['text'][:candidate['offset']]))
    size = len(normalized(candidate['from']))
    if selected and expected == stream and size:
        spans = [w for w in selected for _ in normalized(w['text'])]
        left, right = spans[pos]['startMs'], spans[pos + size - 1]['endMs']
        center = (left + right) // 2
        samples = [center, center + 350, center - 350]
    else:
        # Coarse sampling of the relevant part of the segment when no word
        # alignment survives. These are frame queries, never word timestamps.
        position = pos / max(1, len(expected))
        ticks = (1, 2, 3) if position < 1/3 else (9, 10, 11) if position >= 2/3 else (4, 6, 8)
        samples = [a + (b - a) * n // 12 for n in ticks]
    return sorted(set(min(b, max(a, t)) for t in samples))


def candidate_frame_times(data, candidates):
    return [frame_times(data['segments'][c['index']], c, data['words'], data['durationMs']) for c in candidates]


def prefix_agreement(first, second):
    size = 0
    for a, b in zip(first, second):
        if a != b:
            break
        size += 1
    return size


def anchored_characters(first, second):
    prefix = prefix_agreement(first, second)
    if prefix and min(len(first), len(second)) > prefix + 3:
        continuation = prefix_agreement(first[prefix+1:], second[prefix+1:])
        if continuation >= 3:
            return prefix + continuation
    return prefix


def nearby_anchor(first, second):
    # A verified title homophone may border another ASR error. Bridge at
    # most two near-sounding characters, then require four literal matches.
    for length in (1, 2):
        a, b = first[:length], second[:length]
        if len(a) != length or len(b) != length or a == b or not all('\u3400' <= c <= '\u9fff' for c in a+b):
            continue
        following = prefix_agreement(first[length:], second[length:])
        pairs = list(zip(syllables(a), syllables(b)))
        if following >= 4 and len(pairs) == length and all(x == y or nearby_syllable(x, y) for x, y in pairs):
            return following
    return 0


def same_narration(before, after, visible_left, visible_right):
    left = anchored_characters(before[::-1], visible_left[::-1])
    right = anchored_characters(after, visible_right)
    if left + right < 3 or max(left, right) < 2:
        return False
    # A word inside both lines requires a match on both sides. If one line
    # ends at a different subtitle boundary, require one long, unambiguous
    # phrase on the other side. A mismatch is not a boundary.
    if before and after:
        if visible_left and visible_right:
            return left >= 1 and right >= 1
        # At a truncated boundary the long anchor must be contiguous and unique.
        left = prefix_agreement(before[::-1], visible_left[::-1])
        right = prefix_agreement(after, visible_right)
        anchor = visible_left[-left:] if left else visible_right[:right]
        return max(left, right) >= 5 and (before + '\0' + after).count(anchor) == 1
    return True


def possible_edits(title, sentence, candidate, line):
    """Locate the same spoken line using text on both sides of the term."""
    before = normalized(sentence[:candidate['offset']])
    after = normalized(sentence[candidate['offset'] + len(candidate['from']):])
    src = candidate['from']
    visible = ''.join(c for c in line if c.isalnum())
    if len(visible) > 160 or normalized(src) in normalized(visible):
        return []
    results = []
    for size in range(max(2, len(src) - 1), min(16, len(visible), len(src) + 1) + 1):
        for start in range(len(visible) - size + 1):
            to = visible[start:start + size]
            visible_left, visible_right = normalized(visible[:start]), normalized(visible[start + size:])
            left = anchored_characters(before[::-1], visible_left[::-1])
            right = anchored_characters(after, visible_right)
            if not same_narration(before, after, visible_left, visible_right):
                if to not in title or len(src) != len(to) or syllables(src) != syllables(to):
                    continue
                if prefix_agreement(before[::-1], visible_left[::-1]) >= 2:
                    right = nearby_anchor(after, visible_right)
                    if not right:
                        continue
                elif prefix_agreement(after, visible_right) >= 2:
                    left = nearby_anchor(before[::-1], visible_left[::-1])
                    if not left:
                        continue
                else:
                    continue
            if not TERM.fullmatch(to):
                continue
            # A real anchor, a near-sounding term, and the model's verdict
            # must all agree. Different narration/film lines fail alignment.
            sound = SequenceMatcher(None, ''.join(syllables(src)), ''.join(syllables(to))).ratio()
            supported_title_name = to in title and confusable_name(syllables(src), syllables(to))
            if sound < (0.52 if to in title else 0.72) and not supported_title_name:
                continue
            results.append((to, (min(12, left + right), int(to in title), sound)))
    best = max((score for _, score in results), default=None)
    return [(term, score) for term, score in results if score == best]


def companion_terms(sentence, line, primary_span):
    # Inspect the rest of a line already established as matching the narration.
    # Single-character edits can be part of a two-character name: include one
    # shared neighbor. The second term needs its own model decision and two frames.
    positions = [i for i, c in enumerate(sentence) if c.isalnum()]
    clean = ''.join(sentence[i] for i in positions)
    visible = ''.join(c for c in line if c.isalnum())
    matcher = SequenceMatcher(None, clean, visible, autojunk=False)
    for op, a, b, c, d in matcher.get_opcodes():
        if op != 'replace' or not (1 <= b - a == d - c <= 8):
            continue
        if b - a == 1:
            if b < len(clean) and d < len(visible) and clean[b] == visible[d]:
                b, d = b + 1, d + 1
            elif a and c and clean[a-1] == visible[c-1]:
                a, c = a - 1, c - 1
            else:
                continue
        start, stop = positions[a], positions[b-1] + 1
        src, target = sentence[start:stop], visible[c:d]
        # A neighboring discrepancy may be ordinary speech used only to align
        # the name. Require separate text between names before proposing it.
        if (not (stop + 2 <= primary_span[0] or start >= primary_span[1] + 2) or not HAN.fullmatch(src)
                or not HAN.fullmatch(target) or syllables(src) != syllables(target)):
            continue
        if same_narration(normalized(sentence[:start]), normalized(sentence[stop:]), visible[:c], visible[d:]):
            yield start, src, target


def write_png(path, pixels):
    def chunk(kind, value):
        return struct.pack('>I', len(value)) + kind + value + struct.pack('>I', zlib.crc32(kind + value))
    h, w = pixels.shape[:2]
    color = 2 if pixels.ndim == 3 else 0
    data = b''.join(b'\0' + row.tobytes() for row in pixels)
    path.write_bytes(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, color, 0, 0, 0))
                     + chunk(b'IDAT', zlib.compress(data, level=1)) + chunk(b'IEND', b''))


def read_frames(parent, ffmpeg, video, times, directory):
    import numpy as np
    size = (854, 480)
    decoded = []
    clips = {entry['atMs']: entry['path'] for entry in video['frames']} if isinstance(video, dict) else None
    # Temporary local video only; demuxing must not initiate other requests.
    for at in times:
        source = video if clips is None else clips.get(at)
        if not source:
            continue
        path = directory / 'frame.rgb'
        path.unlink(missing_ok=True)
        result = parent.run_decoder([ffmpeg, '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
            '-protocol_whitelist', 'file,pipe', '-f', 'mov',
            # Original fragment timestamps survive copying. Input -ss normally
            # adds the shortened file's start_time, which would seek twice.
            *(['-seek_timestamp', '1'] if clips is not None else []), '-ss', str(at / 1000), '-i', source,
            '-frames:v', '1', '-vf', 'scale=854:480:force_original_aspect_ratio=decrease,pad=854:480:(ow-iw)/2:(oh-ih)/2',
            '-pix_fmt', 'rgb24', '-f', 'rawvideo', str(path)], timeout=6)
        if result.returncode or not path.exists() or path.stat().st_size != size[0] * size[1] * 3:
            continue
        frame = np.fromfile(path, dtype=np.uint8).reshape(size[1], size[0], 3)
        decoded.append(at)
        write_png(directory / f'{at}-full.png', frame)
        # Preserve all original lines in the full image. Extra high-contrast
        # views help OCR outlined yellow captions, whether at the top or bottom.
        red, green, blue = frame.astype(np.int16).transpose(2, 0, 1)
        yellow = (red > 120) & (green > 100) & (np.minimum(red, green) - blue > 48)
        for name, band in [('top', yellow[:96]), ('bottom', yellow[-96:])]:
            if band.sum() < 60:
                continue
            mask = np.where(band, 0, 255).astype(np.uint8).repeat(2, axis=0).repeat(2, axis=1)
            write_png(directory / f'{at}-{name}.png', mask)
    if not decoded or (clips is not None and len(decoded) != len(times)):
        return {}, len(decoded), 'frame_unavailable'
    shell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    result = parent.run_decoder([str(shell), '-NoProfile', '-NonInteractive', '-File',
        str(Path(__file__).with_name('visual_ocr.ps1')), '-Directory', str(directory)], timeout=35)
    if result.returncode:
        return {}, len(decoded), 'ocr_unavailable'
    raw = json.loads((directory / 'lines.json').read_text('utf-8-sig'))
    lines = defaultdict(set)
    for key, texts in raw.items():
        at = int(key.split('-')[0])
        lines[at].update(s for s in texts if isinstance(s, str) and 0 < len(s) <= 256)
    return lines, len(decoded), None


def verify(parent, model, args, data):
    candidates, segments = data['candidates'], data['segments']
    times = data['sampleTimes'] if 'sampleTimes' in data else candidate_frame_times(data, candidates)
    requested = sorted({at for group in times for at in group})
    with tempfile.TemporaryDirectory(dir=args.directory, prefix='screens-') as directory:
        lines, count, reason = read_frames(parent, args.ffmpeg, data['video'], requested, Path(directory))
    if isinstance(data['video'], dict) and count != len(requested):
        return {'retryFullVideo': True}
    changes = []
    decisions = 0
    unchanged = 0
    changed_spans = set()
    for candidate, samples in zip(candidates, times):
        index = candidate['index']
        sentence = segments[index]['text']
        if (index, candidate['offset']) in changed_spans:
            continue
        evidence = defaultdict(dict)
        matches = set()
        for at in samples:
            for line in sorted(lines.get(at, ())):
                # A matching name with the same surrounding narration is positive
                # counter-evidence even if a different overlay suggests an edit.
                src = candidate['from']
                clean_line = normalized(line)
                for m in re.finditer(re.escape(normalized(src)), clean_line):
                    if same_narration(normalized(sentence[:candidate['offset']]),
                                      normalized(sentence[candidate['offset'] + len(src):]),
                                      clean_line[:m.start()], clean_line[m.end():]):
                        matches.add(at)
                for term, score in possible_edits(data['title'], sentence, candidate, line):
                    if at not in evidence[term] or score > evidence[term][at][0]:
                        evidence[term][at] = (score, line)
        # Multiple OCR variants of one image count as a single frame.
        if matches:
            unchanged += int(len(matches) >= 2)
            continue
        confirmed = [term for term, hits in evidence.items() if len(hits) >= 2]
        if len(confirmed) != 1:
            continue
        to = confirmed[0]
        at, (_, line) = max(sorted(evidence[to].items()), key=lambda item: item[1][0])
        def decision_context(source, target, pos, screen, count):
            # The Windows OCR inserts spaces between neighboring Han characters.
            # Preserve real Latin spaces and show the model the visible name.
            caption = re.sub(r'(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])', '', screen)
            return {'节目标题': data['title'], '前文': segments[index-1]['text'] if index else data['previous'],
                   '原句': sentence, '后文': segments[index+1]['text'] if index+1 < len(segments) else '',
                   '画面字幕': caption, '原词': source, '待核对写法': target, '同一写法的独立画面数': count,
                   '候选句': sentence[:pos] + target + sentence[pos + len(source):]}
        decisions += 1
        if model.approves(decision_context(candidate['from'], to, candidate['offset'], line, len(evidence[to]))):
            # Python indexes code points, JS slices UTF-16 code units.
            offset = len(sentence[:candidate['offset']].encode('utf-16-le')) // 2
            changes.append({**candidate, 'offset': offset, 'to': to, 'atMs': at})
            changed_spans.add((index, candidate['offset']))
            primary = candidate['offset'], candidate['offset'] + len(candidate['from'])
            if len(candidate['from']) != len(to):
                continue
            anchored = sentence[:primary[0]] + to + sentence[primary[1]:]
            companions = defaultdict(lambda: defaultdict(dict))
            for when, (_, screen) in evidence[to].items():
                for pos, src, alt in companion_terms(anchored, screen, primary):
                    companions[(pos, src)][alt][when] = screen
            for (pos, src), choices in companions.items():
                alternatives = [(alt, frames) for alt, frames in choices.items() if len(frames) >= 2]
                if len(alternatives) != 1 or (index, pos) in changed_spans:
                    continue
                alt, frames = alternatives[0]
                # An alternative layer preserving the original or offering
                # another equally grounded spelling vetoes the companion.
                conflicted = any(
                    (normalized(src) in normalized(line) and
                     same_narration(normalized(anchored[:pos]), normalized(anchored[pos+len(src):]),
                                    normalized(line).partition(normalized(src))[0],
                                    normalized(line).partition(normalized(src))[2]))
                    or any(term != alt for term, _ in possible_edits(data['title'], anchored,
                                {'offset': pos, 'from': src}, line))
                    for when in frames for line in lines.get(when, ()))
                if conflicted:
                    continue
                when = min(frames)
                decisions += 1
                if model.approves(decision_context(src, alt, pos, frames[when], len(frames))):
                    offset = len(sentence[:pos].encode('utf-16-le')) // 2
                    changes.append({'index': index, 'offset': offset, 'from': src, 'to': alt, 'atMs': when})
                    changed_spans.add((index, pos))
    return {'changes': changes, 'frames': count, 'ocrFrames': sum(bool(v) for v in lines.values()),
            'modelDecisions': decisions, 'unchangedOnScreen': unchanged, 'reason': reason}


def main():
    parser = argparse.ArgumentParser()
    for name in ('model', 'directory', 'ffmpeg'):
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--context-title-file')
    args = parser.parse_args()
    with ParentPipe() as parent:
        parent.expect('start')
        model = ReviewerModel(args.model)
        if args.context_title_file:
            model.title_terms(Path(args.context_title_file).read_text(encoding='utf-8'))
        while True:
            parent.expect('continue')
            raw = (Path(args.directory) / 'visual-input.json').read_bytes()
            if len(raw) > 500_000:
                raise ValueError('oversize request')
            data = json.loads(raw)
            if data['op'] == 'detect':
                candidates = detect(model, data)
                result = {'candidates': candidates, 'sampleTimes': candidate_frame_times(data, candidates)}
            else:
                result = verify(parent, model, args, data)
            print(json.dumps(result, separators=(',', ':')), flush=True)


if __name__ == '__main__':
    main()

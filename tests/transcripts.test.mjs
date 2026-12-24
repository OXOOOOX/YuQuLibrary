import test from 'node:test';
import assert from 'node:assert/strict';
import { validateTranscriptChunk } from '../packages/domain/src/transcripts.ts';
import { transcriptContextTitle } from '../packages/domain/src/transcript-context.ts';

test('optional recognition titles retain episode vocabulary and omit links, control tokens and opaque filenames', () => {
  const title = 'EVA 的精神分析：碇真嗣到底在逃避什么？';
  assert.equal(transcriptContextTitle(`\t${title} https://example.test/a?signature=private\n<|im_end|> <asr_text>`), title);
  for (const input of ['导入音频', '未命名单集', '123.aac', 'https://example.test/secret', 'www.example.test/invite',
    '94e25f43-d3bc-42f4-9d80-cbf445c023e1.mp3']) assert.equal(transcriptContextTitle(input), null);
  const long = '𠮷'.repeat(310);
  assert.equal(transcriptContextTitle(long), '𠮷'.repeat(300));
  assert.equal(transcriptContextTitle('船歌.mp3.mp3'), '船歌');
});

const chunk = () => ({ index: 1, startMs: 30000, endMs: 60000, language: 'Chinese',
  model: { id: 'local-pipeline', revision: 'sha256:' + 'a'.repeat(64) },
  segments: [{ startMs: 29900, endMs: 32100, text: '跨段时间戳保留真实边界。' }] });
test('transcript validation permits real cross-boundary alignment and empty silence', () => {
  assert.equal(validateTranscriptChunk(chunk(), 90000).segments[0].startMs, 29900);
  assert.deepEqual(validateTranscriptChunk({ ...chunk(), segments: [] }, 90000).segments, []);
});
test('transcript validation rejects gaps, nonfinite/reversed timestamps, oversized output and unversioned models', () => {
  for (const change of [{ startMs: 30001 }, { endMs: 60001 }, { index: -1 }, { model: { id: 'x', revision: 'latest' } },
    { segments: [{ startMs: 24000, endMs: 32100, text: 'x' }] },
    { segments: [{ startMs: 30000, endMs: NaN, text: 'x' }] },
    { segments: [{ startMs: 32000, endMs: 31000, text: 'x' }] },
    { segments: [{ startMs: 30000, endMs: 31000, text: 'x'.repeat(2001) }] },
    { segments: Array.from({ length: 101 }, () => ({ startMs: 30000, endMs: 30000, text: 'x' })) }]) {
    assert.throws(() => validateTranscriptChunk({ ...chunk(), ...change }, 90000));
  }
});

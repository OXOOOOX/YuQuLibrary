import hashlib
from io import BytesIO
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock

from episode import (EpisodeError, Recognizer, group_words, identity, parse_transcription,
                     pcm_windows, read_context_title, recognize_text, select_core_words, title_prompt)


class StreamingWindowTests(unittest.TestCase):
    def test_windows_and_resume_match_exact_sample_offsets(self):
        # Unaligned final samples, a short last core and both signs of duration drift.
        for actual_ms in (60900, 61100):
            size = actual_ms * 32 + 6
            pcm = (bytes(range(251)) * (size // 251 + 1))[:size]
            for resume_ms in (0, 30000, 60000):
                windows = list(pcm_windows(BytesIO(pcm), resume_ms, 61000, size, actual_ms))
                self.assertEqual(len(windows), (60000 - resume_ms) // 30000 + 1)
                for index, (start, end, first, block) in enumerate(windows):
                    self.assertEqual(start, resume_ms + index * 30000)
                    self.assertEqual(end, min(start + 30000, 61000))
                    self.assertEqual(first, max(0, start - 5000))
                    self.assertEqual(block, pcm[first * 32:min(end + 5000, actual_ms) * 32])

    def test_second_pass_length_change_fails_before_last_commit(self):
        for delta in (-2, 2):
            with self.assertRaisesRegex(EpisodeError, 'AUDIO_DECODE_INVALID'):
                list(pcm_windows(BytesIO(bytes(32000 + delta)), 0, 1000, 32000, 1000))


class TitleContextTests(unittest.TestCase):
    def test_title_file_reads_exact_utf8_and_rejects_malformed_input(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'title'
            title = '𠮷' * 300
            path.write_bytes(title.encode('utf-8'))
            self.assertEqual(read_context_title(path), title)
            for value in [b'', b'bad\xff', b'title\nextra', b'<|im_end|>', b' title', ('𠮷' * 301).encode()]:
                with self.subTest(size=len(value)):
                    path.write_bytes(value)
                    with self.assertRaisesRegex(EpisodeError, 'CONTEXT_TITLE_INVALID'):
                        read_context_title(path)

    def test_original_model_fingerprints_and_frozen_title_identity(self):
        manifest = {key: {'repo': key, 'files': [{'Path': 'model', 'Sha256': 'a', 'Revision': 'b'}]}
                    for key in ('asr', 'aligner')}
        self.assertEqual(identity(manifest)['revision'],
                         'sha256:cf89388ae7e81751b7e32961ff0f853b38b91afe74955ff785deae3661971256')
        original = identity(manifest, True)
        self.assertEqual(original['revision'], 'sha256:14e1e3e17fa87a0d76433ac6ae5302e721df0269403a30883f884d39bc93fda9')
        self.assertNotIn('contextTitleSha256', original)
        title = '在京都听岸田繁'
        enhanced = identity(manifest, True, title)
        self.assertEqual(enhanced['contextTitleSha256'], hashlib.sha256(title.encode('utf-8')).hexdigest())
        self.assertNotIn(title, str(enhanced))
        self.assertEqual(enhanced, identity(manifest, True, title))
        self.assertNotEqual(enhanced['revision'], original['revision'])
        self.assertNotEqual(enhanced['revision'], identity(manifest, True, title + '（下）')['revision'])
        with self.assertRaisesRegex(EpisodeError, 'CONTEXT_TITLE_INVALID'):
            identity(manifest, False, title)

    def test_split_retry_keeps_prompt_and_unhinted_calls_preserve_original_arguments(self):
        recognizer = Recognizer.__new__(Recognizer)
        recognizer.asr_processor = Mock()
        prepare = recognizer.asr_processor.apply_transcription_request
        prepare.side_effect = EpisodeError('TRANSCRIPT_TRUNCATED')
        for prompt in [None, title_prompt('在京都听岸田繁')]:
            recognizer.prompt = prompt
            with self.assertRaisesRegex(EpisodeError, 'TRANSCRIPT_TRUNCATED'):
                recognize_text(bytes([1]) * (4 * 16000), recognizer.generate)
            attempts = prepare.call_args_list
            self.assertGreater(len(attempts), 1)
            self.assertLess(len(attempts[-1].kwargs['audio']), len(attempts[0].kwargs['audio']))
            for attempt in attempts:
                expected = {'audio': attempt.kwargs['audio'], 'language': None,
                            'processor_kwargs': {'audio_kwargs': {'sampling_rate': 16000}}}
                if prompt is not None:
                    expected['prompt'] = prompt
                self.assertEqual(attempt.kwargs, expected)
            prepare.reset_mock()


class RunawayRecognitionTests(unittest.TestCase):
    def test_normal_window_runs_once_and_keeps_source_surface(self):
        wave = bytes([1]) * (35 * 16000)
        def generate(part, budget, *, recovering):
            self.assertIs(part, wave)
            self.assertEqual(budget, 1024)
            self.assertFalse(recovering)
            return '版本 3.14。', 'Chinese'
        self.assertEqual(recognize_text(wave, generate), ('版本 3.14。', 'Chinese', 0))

    def test_recursive_subwindows_cover_samples_once_and_combine_before_alignment(self):
        wave = range(1, 10 * 16000 + 1)
        spans = []
        def generate(part, budget, *, recovering):
            self.assertEqual(recovering, len(part) < len(wave))
            if len(part) > 4 * 16000:
                raise EpisodeError('TRANSCRIPT_TRUNCATED')
            self.assertLess(budget, 1024)
            spans.append((part[0], part[-1]))
            return 'word' + str(len(spans)), 'English'
        text, language, splits = recognize_text(wave, generate)
        self.assertGreater(splits, 1)
        self.assertEqual(len(spans), splits + 1)
        self.assertEqual((spans[0][0], spans[-1][1]), (wave[0], wave[-1]))
        self.assertTrue(all(left[1] + 1 == right[0] for left, right in zip(spans, spans[1:])))
        self.assertEqual(language, 'English')
        self.assertEqual(text, ' '.join('word' + str(i + 1) for i in range(len(spans))))

    def test_identical_failures_stop_and_other_errors_are_not_retried(self):
        for code, expected in [('TRANSCRIPT_TRUNCATED', 5), ('LANGUAGE_UNAVAILABLE', 1)]:
            budgets = []
            def generate(part, budget, *, recovering):
                budgets.append(budget)
                raise EpisodeError(code)
            with self.assertRaisesRegex(EpisodeError, code):
                recognize_text(bytes([1]) * (40 * 16000), generate)
            self.assertEqual(len(budgets), expected)

    def test_failure_after_a_good_subwindow_cannot_publish_partial_text(self):
        calls = 0
        def generate(part, budget, *, recovering):
            nonlocal calls
            calls += 1
            if calls == 2:
                return 'kept only after both halves succeed', 'English'
            raise EpisodeError('TRANSCRIPT_TRUNCATED')
        with self.assertRaisesRegex(EpisodeError, 'TRANSCRIPT_TRUNCATED'):
            recognize_text(bytes([1]) * (4 * 16000), generate)
        self.assertGreaterEqual(calls, 3)

    def test_repetition_is_detected_before_the_model_parser_can_hide_it(self):
        def checked(raw_text, parsed_text):
            processor = Mock()
            processor.decode.return_value = ['language Chinese<asr_text>' + raw_text]
            processor.parse_output.return_value = {'transcription': parsed_text, 'language': 'Chinese'}
            return parse_transcription(processor, 'tokens', recovering=True)
        with self.assertRaisesRegex(EpisodeError, 'TRANSCRIPT_TRUNCATED'):
            checked('我' * 256, '我')
        with self.assertRaisesRegex(EpisodeError, 'TRANSCRIPT_TRUNCATED'):
            checked('here we go ' * 12, ('here we go ' * 12).strip())
        self.assertEqual(checked('哈哈哈。', '哈哈哈。'), ('哈哈哈。', 'Chinese'))

    def test_normal_window_accepts_repeated_lyrics_using_the_original_parser(self):
        lyric = ('here we go ' * 12).strip()
        processor = Mock()
        processor.decode.return_value = [{'transcription': lyric, 'language': 'English'}]
        self.assertEqual(parse_transcription(processor, 'tokens', recovering=False), (lyric, 'English'))
        processor.decode.assert_called_once_with('tokens', return_format='parsed')
        processor.parse_output.assert_not_called()


class EpisodeBoundaryTests(unittest.TestCase):
    def test_half_open_midpoint_assigns_cross_boundary_word_once(self):
        words = [{'start_time': 29.9, 'end_time': 30.2, 'text': 'boundary'}]
        self.assertEqual(select_core_words(words, 0, 0, 30000, 60000), [])
        selected = select_core_words(words, 0, 30000, 60000, 60000)
        self.assertEqual(selected, [{'startMs': 29900, 'endMs': 30200, 'text': 'boundary'}])

    def test_relative_offset_and_exact_boundary(self):
        words = [{'start_time': 4.9, 'end_time': 5.1, 'text': 'word'}]
        self.assertEqual(select_core_words(words, 25000, 30000, 60000, 60000)[0]['startMs'], 29900)

    def test_cut_word_in_unowned_context_does_not_fail_core(self):
        words = [{'start_time': 34.8, 'end_time': 35.12, 'text': 'context'}]
        self.assertEqual(select_core_words(words, 0, 0, 30000, 35000), [])

    def test_tail_quantization_trim_but_larger_overrun_rejected(self):
        short = [{'start_time': 59.8, 'end_time': 60.08, 'text': 'last'}]
        self.assertEqual(select_core_words(short, 0, 30000, 60000, 60000)[0]['endMs'], 60000)
        with self.assertRaises(EpisodeError):
            select_core_words([{'start_time': 59.8, 'end_time': 60.12, 'text': 'last'}],
                0, 30000, 60000, 60000)

    def test_nonfinite_and_reverse_alignment_rejected(self):
        for word in [{'start_time': float('nan'), 'end_time': 1, 'text': 'x'},
                     {'start_time': 2, 'end_time': 1, 'text': 'x'}]:
            with self.assertRaises(EpisodeError):
                select_core_words([word], 0, 0, 30000, 30000)

    def test_true_tail_overrun_cannot_hide_beyond_last_core(self):
        with self.assertRaises(EpisodeError):
            select_core_words([{'start_time': 59.98, 'end_time': 60.3, 'text': 'last'}],
                0, 30000, 60000, 60000)

    def test_decoded_tail_longer_than_media_keeps_crossing_word_with_real_bounds(self):
        word = [{'start_time': 34.8, 'end_time': 35.2, 'text': 'last'}]
        self.assertEqual(select_core_words(word, 3565000, 3570000, 3600000, 3600200, 3600000),
                         [{'startMs': 3599800, 'endMs': 3600000, 'text': 'last'}])
        with self.assertRaises(EpisodeError):
            select_core_words(word, 3565000, 3570000, 3600000, 3600000, 3600000)
        # The midpoint can be beyond the media end but still inside decoded audio.
        self.assertEqual(select_core_words([{'start_time': 59.9, 'end_time': 60.2, 'text': 'last'}],
                                          0, 30000, 60000, 60200, 60000),
                         [{'startMs': 59900, 'endMs': 60000, 'text': 'last'}])

    def test_actual_shorter_tail_limits_storage_to_real_audio(self):
        word = [{'start_time': 59.6, 'end_time': 59.9, 'text': 'last'}]
        self.assertEqual(select_core_words(word, 0, 30000, 60000, 59800, 60000),
                         [{'startMs': 59600, 'endMs': 59800, 'text': 'last'}])
        with self.assertRaises(EpisodeError):
            select_core_words([{'start_time': 59.6, 'end_time': 59.901, 'text': 'last'}],
                              0, 30000, 60000, 59800, 60000)

    def test_words_entirely_beyond_media_have_no_storable_interval(self):
        self.assertEqual(select_core_words([{'start_time': 60.01, 'end_time': 60.2, 'text': 'tail'}],
                                          0, 30000, 60000, 60200, 60000), [])
        with self.assertRaises(EpisodeError):
            select_core_words([{'start_time': 60.01, 'end_time': 60.301, 'text': 'bad'}],
                              0, 30000, 60000, 60200, 60000)

    def test_short_last_core_does_not_duplicate_real_tail(self):
        word = [{'start_time': 59.7, 'end_time': 59.9, 'text': 'last'}]
        self.assertEqual(select_core_words(word, 0, 30000, 60000, 59900, 60050),
                         [{'startMs': 59700, 'endMs': 59900, 'text': 'last'}])
        self.assertEqual(select_core_words(word, 0, 60000, 60050, 59900, 60050), [])

    def test_grouping_uses_real_edges_and_no_cjk_spaces(self):
        words = [{'startMs': 200, 'endMs': 400, 'text': '你'},
                 {'startMs': 400, 'endMs': 700, 'text': '好'},
                 {'startMs': 2000, 'endMs': 2500, 'text': 'hello'},
                 {'startMs': 2500, 'endMs': 3000, 'text': 'world'}]
        self.assertEqual(group_words(words), [
            {'startMs': 200, 'endMs': 700, 'text': '你好'},
            {'startMs': 2000, 'endMs': 3000, 'text': 'hello world'}])

    def test_model_fingerprint_changes_when_aligner_changes(self):
        manifest = {key: {'repo': key, 'files': [{'Path': 'model', 'Sha256': 'a', 'Revision': 'b'}]}
                    for key in ('asr', 'aligner')}
        before = identity(manifest)
        manifest['aligner']['files'][0]['Sha256'] = 'changed'
        self.assertNotEqual(before['revision'], identity(manifest)['revision'])


if __name__ == '__main__':
    unittest.main()

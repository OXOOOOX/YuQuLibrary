from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import visual_review as review


class RecordingModel:
    def __init__(self, verdict=True, suspects=(), title_terms=()):
        self.verdict = verdict
        self.terms = set(suspects)
        self.data = []
        self.terms_in_title = title_terms

    def title_terms(self, title):
        return self.terms_in_title

    def suspects(self, data):
        return self.terms

    def approves(self, data):
        self.data.append(data)
        return self.verdict


class VisualProofTest(unittest.TestCase):
    def test_retry_whole_video_only_when_a_requested_frame_cannot_be_decoded(self):
        data = {'candidates': [{'index': 0, 'offset': 0, 'from': '真四'}], 'sampleTimes': [[1100, 1200, 1300]],
                'segments': [{'startMs': 1000, 'endMs': 1500, 'text': '真四'}], 'video': {'frames': []}}
        with TemporaryDirectory() as directory:
            args = SimpleNamespace(directory=directory, ffmpeg='unused')
            for decoded, reason in [(2, 'frame_unavailable'), (3, 'ocr_unavailable'), (3, None)]:
                with self.subTest(decoded=decoded, reason=reason), patch.object(
                        review, 'read_frames', return_value=({}, decoded, reason)):
                    result = review.verify(None, RecordingModel(), args, data)
                    if decoded < 3:
                        self.assertEqual(result, {'retryFullVideo': True})
                    else:
                        self.assertEqual(result['changes'], [])
                        self.assertNotIn('retryFullVideo', result)

    def proof(self, text, lines, model=None, source='真四', title='人物真嗣'):
        candidate = {'index': 0, 'offset': text.index(source), 'from': source}
        segment = {'text': text, 'startMs': 1000, 'endMs': 3000}
        data = {'title': title, 'previous': '前一句', 'video': 'unused', 'durationMs': 5000,
                'segments': [segment], 'words': [], 'candidates': [candidate]}
        times = review.frame_times(segment, candidate, [], 5000)
        readings = {at: set(lines[i]) for i, at in enumerate(times)}
        with TemporaryDirectory() as directory, patch.object(review, 'read_frames', return_value=(readings, 3, None)):
            return review.verify(None, model or RecordingModel(),
                                 SimpleNamespace(directory=directory, ffmpeg='unused'), data)

    def test_word_anchors_and_ambiguous_layers(self):
        dialogue = '在这里真司离开车站'
        narration = '在这里真嗣拒绝任务'
        source = '在这里真四拒绝任务。'
        self.assertEqual(self.proof(source, [[dialogue]] * 3)['changes'], [])
        self.assertEqual(self.proof(source, [[dialogue, narration]] * 3)['changes'][0]['to'], '真嗣')
        self.assertEqual(self.proof(source, [[narration, '在这里真司拒绝任务']] * 3)['changes'], [])

    def test_same_frame_twice_cannot_vote_and_original_on_screen_vetoes(self):
        src, sub = '真四接受了这套要求。', '真嗣接受了这套要求'
        self.assertEqual(self.proof(src, [[sub, sub], [], []])['changes'], [])
        self.assertEqual(self.proof(src, [[sub, src], [sub], [sub]])['changes'], [])
        self.assertEqual(self.proof(src, [[src], [src], [src]])['unchangedOnScreen'], 1)
        veto = RecordingModel(False)
        report = self.proof(src, [[sub]] * 3, veto)
        self.assertEqual(report['modelDecisions'], 1)
        self.assertEqual(report['changes'], [])
        self.assertEqual(veto.data[0]['前文'], '前一句')

    def test_non_bmp_offsets_and_mid_sentence_word_timing(self):
        data = self.proof('😀真四接受了这套要求。', [['真嗣接受了这套要求']] * 3)
        self.assertEqual(data['changes'][0]['offset'], 2)
        segment = {'startMs': 30000, 'endMs': 48000, 'text': '前文真四出现。'}
        words = [{'startMs': 30000, 'endMs': 30100, 'text': '前文'},
                 {'startMs': 40500, 'endMs': 40600, 'text': '真四'},
                 {'startMs': 41000, 'endMs': 48000, 'text': '出现。'}]
        self.assertEqual(review.frame_times(segment, {'offset': 2, 'from': '真四'}, words, 50000), [40200, 40550, 40900])

    def test_title_homophones_generalize_to_new_subject_and_ignore_hallucinated_candidates(self):
        result = review.detect(RecordingModel(suspects=['我编的', '不存在']), {'title': '介绍拓扑学', 'previous': '',
            'segments': [{'text': '他说拓普很值得研究。'}]})
        self.assertEqual(result, [{'index': 0, 'offset': 2, 'from': '拓普'}])

    def test_neighboring_initial_and_vowel_require_an_exact_second_syllable_and_a_title_entity(self):
        title = '今天介绍人物林森'
        text = '邻升开口讲课，邻参只是旁观。'
        self.assertIn('邻升', review.title_homophones(title, text, ['林森']))
        self.assertNotIn('邻参', review.title_homophones(title, text, ['林森']))
        self.assertNotIn('邻升', review.title_homophones(title, text))
        self.assertIn('金四', review.title_homophones('碇真嗣的故事', '这件事放在金四身上。', ['碇真嗣', '真嗣']))

    def test_single_error_outside_name_still_needs_several_surrounding_characters(self):
        old = '金四最强说的话是对不起。'
        candidate = {'offset': 0, 'from': '金四'}
        result = review.possible_edits('关于真嗣', old, candidate, '真嗣最常说的话是')
        self.assertEqual([term for term, _ in result], ['真嗣'])
        self.assertEqual(review.possible_edits('关于真嗣', old, candidate, '真嗣最好看见了他'), [])

    def test_two_misheard_syllables_and_second_name_on_same_caption(self):
        self.assertIn('监视', review.title_homophones('人物真嗣', '监视可以依赖梅里。', ['真嗣']))
        candidate = {'offset': 0, 'from': '监视'}
        self.assertEqual(review.possible_edits('人物真嗣', '监视可以依赖梅里。', candidate,
                                                '真嗣可以依赖美里')[0][0], '真嗣')
        self.assertEqual(list(review.companion_terms('真嗣可以依赖梅里，却感到不安。',
                                                     '真嗣可以依赖美里', (0, 2))), [(6, '梅里', '美里')])
        self.assertEqual(list(review.companion_terms('真嗣可以依赖梅里，却感到不安。',
                                                     '明白，进行重启', (0, 2))), [])

    def test_title_name_precedes_overlapping_guess_and_only_the_name_can_change(self):
        title = '采访李明', '李明'
        raw = '才是黎明时钟无法摆脱的困境。'
        model = RecordingModel(suspects=['明时'], title_terms=[title[1]])
        candidates = review.detect(model, {'title': title[0], 'previous': '', 'segments': [{'text': raw}]})
        self.assertEqual(candidates, [{'index': 0, 'offset': 2, 'from': '黎明'}])
        screen = '这才是李明始终无法摆脱的困境'
        result = self.proof(raw, [[screen]] * 3, model, '黎明', title[0])
        self.assertEqual([(c['from'], c['to']) for c in result['changes']], [('黎明', '李明')])
        self.assertEqual(model.data[-1]['候选句'], '才是李明时钟无法摆脱的困境。')
        self.assertEqual(model.data[-1]['同一写法的独立画面数'], 3)
        # Identical sound with different text on another matching layer must
        # veto the suggestion, even though a title spelling was preferred.
        mixed = [[screen, '这才是黎铭时钟无法摆脱的困境']] * 3
        self.assertEqual(self.proof(raw, mixed, model, '黎明', title[0])['changes'], [])
        # A short common phrase alone cannot establish the two corrupt neighbors.
        self.assertEqual(self.proof(raw, [['这才是李明始终无法']] * 3, model, '黎明', title[0])['changes'], [])


if __name__ == '__main__':
    unittest.main()

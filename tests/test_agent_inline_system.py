"""网关不吃 system 的模型：把正文并进首条用户消息。

聚合网关（agy / 反截断 前缀那些）转发前会重排请求，system 被截断或丢弃。
日志里的表现是输入 token 数不随 system 长度变化 —— 说明模型根本没读到扩展层，
于是退回助手人格按默认策略拒绝。并进对话内容才留得下来。
"""
import os
import tempfile
import unittest

os.environ.setdefault('NAI_TOKEN', 'pst-' + 'x' * 30)
os.environ.setdefault('PROXY_KEYS', 'me:testkey12345')
os.environ.setdefault('DOMAIN', 't')
os.environ.setdefault('LOG_DIR', tempfile.mkdtemp())
os.environ.setdefault('TAG_DICT_URL', '')
os.environ.setdefault('TAG_DICT_FILE', tempfile.mktemp())

from app.agent import _needs_inline_system, to_openai

MSGS = [{'role': 'user', 'text': '画一张雨夜'}, {'role': 'assistant', 'text': '好'}]
IMG = {'mime': 'image/png', 'data': 'aGk='}


class NeedsInlineTests(unittest.TestCase):
    def test_gateway_models_are_detected(self):
        for m in ('[反截断]agy-gemini-3.8-flash-high-search', 'gemini-2.5-pro',
                  '[Devin]gemini-4-argon-high'):
            self.assertTrue(_needs_inline_system(m), m)

    def test_direct_models_keep_their_system(self):
        for m in ('deepseek-chat', '[Mis]deepseek-v4-1-flash-1017', 'gpt-4o',
                  'claude-3-opus', ''):
            self.assertFalse(_needs_inline_system(m), m)


class InlineSystemTests(unittest.TestCase):
    def test_gateway_model_has_no_standalone_system(self):
        b = to_openai('SYS', MSGS, [], 'agy-gemini-3.8')
        self.assertTrue(all(m['role'] != 'system' for m in b['messages']))

    def test_the_body_survives_in_the_first_user_message(self):
        b = to_openai('SYS', MSGS, [], 'agy-gemini-3.8')
        self.assertTrue(b['messages'][0]['content'].startswith('SYS'))
        self.assertIn('画一张雨夜', b['messages'][0]['content'])

    def test_the_body_appears_exactly_once(self):
        b = to_openai('SYS', MSGS, [], 'agy-gemini-3.8')
        joined = str(b['messages'])
        self.assertEqual(joined.count('SYS'), 1)

    def test_direct_model_still_gets_a_system_message(self):
        b = to_openai('SYS', MSGS, [], 'deepseek-chat', deepseek=True)
        self.assertEqual(b['messages'][0], {'role': 'system', 'content': 'SYS'})
        self.assertEqual(b['messages'][1]['role'], 'user')

    def test_multimodal_first_message_keeps_both_parts(self):
        b = to_openai('SYS', [{'role': 'user', 'text': '看图', 'images': [IMG]}], [], 'agy-gemini')
        parts = b['messages'][0]['content']
        self.assertEqual(len(parts), 2)
        self.assertIn('SYS', parts[0]['text'])
        self.assertEqual(parts[1]['type'], 'image_url')

    def test_no_system_means_no_empty_message(self):
        b = to_openai('', MSGS, [], 'agy-gemini')
        self.assertEqual([m['role'] for m in b['messages']], ['user', 'assistant'])
        self.assertEqual(b['messages'][0]['content'], '画一张雨夜')

    def test_empty_first_user_text_does_not_leave_a_dangling_prefix(self):
        b = to_openai('SYS', [{'role': 'user', 'text': ''}], [], 'agy-gemini')
        self.assertEqual(b['messages'][0]['content'], 'SYS')


if __name__ == '__main__':
    unittest.main()

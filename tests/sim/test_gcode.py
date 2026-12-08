import unittest

from sim.gcode import ERRORS, GCodeError, err, fmt3, gcode_name, parse_words


class ParseWordsTest(unittest.TestCase):
    def test_words_and_numbers(self):
        self.assertEqual(parse_words('G1 X10 Y-2.5 Z+.5 F100.'),
                         [('G', '1'), ('X', '10'), ('Y', '-2.5'), ('Z', '+.5'), ('F', '100.')])

    def test_case_and_whitespace_are_ignored(self):
        self.assertEqual(parse_words('g1x 1 0\ty2'), [('G', '1'), ('X', '10'), ('Y', '2')])

    def test_empty(self):
        self.assertEqual(parse_words('  '), [])

    def assertCode(self, text, code):
        with self.assertRaises(GCodeError) as cm:
            parse_words(text)
        self.assertEqual(cm.exception.code, code, text)

    def test_letter_without_number_is_bad_number_format(self):
        self.assertCode('G1 X', 2)
        self.assertCode('G1 XA1', 2)
        self.assertCode('X-', 2)

    def test_text_not_starting_with_a_letter_is_expected_command_letter(self):
        self.assertCode('10', 1)
        self.assertCode('G1 #5', 1)
        self.assertCode('G1 X1 $', 1)


class HelpersTest(unittest.TestCase):
    def test_gcode_name(self):
        self.assertEqual(gcode_name('1'), 'G1')
        self.assertEqual(gcode_name('01'), 'G1')
        self.assertEqual(gcode_name('1.0'), 'G1')
        self.assertEqual(gcode_name('38.2'), 'G38.2')
        self.assertEqual(gcode_name('92.1'), 'G92.1')

    def test_err_reply(self):
        self.assertEqual(err(20), ['error:20', '[MSG:ERR: Unsupported command]'])
        self.assertEqual(err(3, '[MSG:ERR: Bad GCode: X]'),
                         ['[MSG:ERR: Bad GCode: X]', 'error:3', '[MSG:ERR: Invalid statement]'])
        self.assertEqual(err(999), ['error:999', '[MSG:ERR: Error]'])

    def test_gcode_error(self):
        e = GCodeError(22)
        self.assertEqual(e.code, 22)
        self.assertEqual(str(e), ERRORS[22])

    def test_fmt3(self):
        self.assertEqual(fmt3([1, -2.5, 1 / 3]), '1.000,-2.500,0.333')


if __name__ == '__main__':
    unittest.main()

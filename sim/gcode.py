"""G-code words, FluidNC error codes and error replies."""

import re

ERRORS = {
    1: 'Expected command letter',
    2: 'Bad number format',
    3: 'Invalid statement',
    5: 'Setting disabled',
    8: 'Not idle',
    9: 'G-code lock',
    11: 'Line too long',
    13: 'Check door',
    14: 'Startup line too long',
    16: 'Invalid jog command',
    20: 'Unsupported command',
    22: 'Undefined feed rate',
    33: 'Invalid gcode target',
    36: 'Unused words',
    40: 'Check startup pins',
    66: 'Failed to open file',
    81: 'Invalid value',
    182: 'No MPG for axis',
}


def err(code, extra=None):
    """FluidNC acks a failed command with error:N followed by a verbose message."""
    lines = [] if extra is None else [extra]
    return lines + [f'error:{code}', f'[MSG:ERR: {ERRORS.get(code, "Error")}]']


def fmt3(values):
    return ','.join(f'{v:.3f}' for v in values)


class GCodeError(Exception):
    def __init__(self, code):
        super().__init__(ERRORS.get(code, 'Error'))
        self.code = code


WORD_RE = re.compile(r'([A-Z])([-+]?(?:\d+\.?\d*|\.\d+))')


def parse_words(text):
    s = re.sub(r'\s+', '', text.upper())
    words, pos = [], 0
    for m in WORD_RE.finditer(s):
        if m.start() != pos:
            raise GCodeError(2 if s[pos].isalpha() else 1)
        words.append((m.group(1), m.group(2)))
        pos = m.end()
    if pos != len(s):
        raise GCodeError(2 if s[pos].isalpha() else 1)
    return words


def gcode_name(num):
    f = float(num)
    return f'G{int(f)}' if f == int(f) else f'G{f:g}'

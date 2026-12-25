# Сторонние алгоритмы и лицензии

Расширение написано с нуля, но использует идеи и адаптированные фрагменты следующих открытых проектов.

## FFmpeg: фильтр `dialoguenhance`

- Файл: `libavfilter/af_dialoguenhance.c` и `libavfilter/dialoguenhance_template.c`
- Автор: Paul B Mahol, 2022
- Лицензия: LGPL-2.1-or-later
- Ссылка: https://github.com/FFmpeg/FFmpeg
- Что взято: выделение центральной компоненты стереосигнала, VAD по спектральному потоку центра против боковой компоненты, формула усиления центра. В `compressor-worklet.js` перенесено на JavaScript с собственным FFT и буферизацией.

## Tapdeck

- Ссылка: https://github.com/RAOEUS/tapdeck
- Автор: Zach Rice, 2026
- Лицензия: MIT
- Что взято: схема авто-уровня по K-взвешенной громкости (моментная громкость, медленный подъём и быстрый спад, гейт, ограничение диапазона), K-взвешивающие коэффициенты BS.1770, пресеты кино-эквалайзера и параметры кино-компрессора. Код авто-уровня адаптирован под одну фиксированную цепочку.

## Limitr

- Ссылка: https://github.com/ozankaraali/limitr
- Автор: Ozan Karaali, 2026
- Лицензия: MIT
- Что взято: только идеи и описание подхода (опора на речевой диапазон, отделение обычной речи от всплесков, отсутствие общего усиления тихого фона). Код не копировался.

## DialogueBoost

- Ссылка: https://github.com/atsugvA/DialogueBoost
- Лицензия: GPL-3.0
- Что взято: только идея применять `dialoguenhance` к стереодорожке, когда в миксе нет отдельного центрального канала. Код не копировался.

## Текст лицензии MIT (Tapdeck, Limitr)

MIT License

Copyright (c) 2026 Zach Rice
Copyright (c) 2026 Ozan Karaali

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

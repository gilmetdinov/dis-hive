"""Tests of speech_text.speakable: numbers, words, symbols, paths, mixed agent phrases.

Run: ~/.dis-hive/tts-venv/bin/python -m unittest packages/hive-server/voice/test_speech_text.py
(from the repo root) or `python test_speech_text.py` from this folder.
In the ru tables stress marks ('+') are removed: the reading is compared; stress is checked separately.
"""
import os
import random
import re
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from speech_text import speakable  # noqa: E402

ALPHA_RU = set("абвгдеёжзийклмнопрстуфхцчшщъыьэюя ,.!?:;-–…+")
ALPHA_EN = set("abcdefghijklmnopqrstuvwxyz ,.!?:;-'")


def ru(text: str) -> str:
    return speakable(text, "ru").replace("+", "")


def en(text: str) -> str:
    return speakable(text, "en")


RU_GROUPS = {
    'словарь': [
        ('docker', 'докер'),
        ('Запусти docker compose и сделай deploy', 'запусти докер компоуз и сделай деплой'),
        ('commit, merge, pull request, branch, worktree', 'коммит, мёрдж, пулл реквест, бранч, ворктри'),
        ('frontend и backend', 'фронтэнд и бэкэнд'),
        ('Claude Opus, Sonnet и Fable', 'клод опус, сонет и фейбл'),
        ('Codex и Discord', 'кодекс и дискорд'),
        ('GitHub, Python, TypeScript', 'гитхаб, пайтон, тайпскрипт'),
        ('Сделай rebase и force push в main', 'сделай ребейз и форс пуш в мейн'),
        ('Открой issue и сделай review', 'открой ишью и сделай ревью'),
        ('Проверь lint и build, потом release', 'проверь линт и билд, потом релиз'),
        ('Whisper распознал, а Silero озвучил', 'виспер распознал, а силеро озвучил'),
        ('dis-hive и dishive', 'дис хайв и дисхайв'),
    ],
    'незнакомые слова по правилам': [
        ('tokenizer и serializer', 'токенайзер и сериалайзер'),
        ('Это такой checkbox в sidebar', 'это такой чекбокс в сидебар'),
        ('validation, notification, configuration', 'вэлидэйшн, нотификэйшн, конфигарэйшн'),
    ],
    'аббревиатуры': [
        ('API', 'эй пи ай'),
        ('Вызови URL через REST API', 'вызови у эр эл через рэст эй пи ай'),
        ('JSON, SQL, HTML, CSS', 'джейсон, эс кью эл, эйч ти эм эл, си эс эс'),
        ('SSH, VPN и DNS', 'эс эс эйч, ви пи эн и ди эн эс'),
        ('LLM на GPU', 'эл эл эм на джи пи ю'),
        ('NASA и XYZ', 'наса и экс уай зэд'),
        ('Это IDE, а не CLI', 'это ай ди и, а не си эл ай'),
    ],
    'составные': [
        ('hub.ts', 'хаб точка тэ эс'),
        ('user_service.py', 'юзер сервис точка пай'),
        ('getUserById', 'гет юзер бай ай ди'),
        ('kebab-case-name', 'кебэб кейз нейм'),
        ('HTTPServer', 'эйч ти ти пи сервер'),
        ('parseJSON', 'парс джейсон'),
        ('node_modules/.bin', 'нод модули слэш точка бин'),
        ('docker-compose.yml', 'докер компоуз точка ямл'),
        ('.env', 'точка энв'),
        ('README.md', 'ридми точка эм ди'),
    ],
    'числа': [
        ('6.3', 'шесть точка три'),
        ('версия 6.3', 'версия шесть точка три'),
        ('v2.1.348', 'ви два точка один точка триста сорок восемь'),
        ('3.14159', 'три точка один четыре один пять девять'),
        ('0.05', 'ноль точка ноль пять'),
        ('-5', 'минус пять'),
        ('минус 7.5', 'минус семь точка пять'),
        ('100', 'сто'),
        ('1 000 000', 'один миллион'),
        ('2026', 'две тысячи двадцать шесть'),
        ('12,345,678', 'двенадцать миллионов триста сорок пять тысяч шестьсот семьдесят восемь'),
        ('007', 'ноль ноль семь'),
    ],
    'проценты, деньги, время, даты': [
        ('15%', 'пятнадцать процентов'),
        ('1 процент, 2 процента, 5 процентов', 'один процент, два процента, пять процентов'),
        ('21 процент', 'двадцать один процент'),
        ('3.5%', 'три точка пять процента'),
        ('$5', 'пять долларов'),
        ('$5.50', 'пять долларов пятьдесят центов'),
        ('€10', 'десять евро'),
        ('1.2M', 'один точка два миллиона'),
        ('5 руб.', 'пять рублей.'),
        ('12:30', 'двенадцать тридцать'),
        ('09:05', 'девять ноль пять'),
        ('12:00', 'двенадцать часов'),
        ('3:30 PM', 'три тридцать пи эм'),
        ('14.12.2026', 'четырнадцатое декабря две тысячи двадцать шестого года'),
        ('2026-12-14', 'четырнадцатое декабря две тысячи двадцать шестого года'),
        ('2026-12-14T10:30:00Z', 'четырнадцатое декабря две тысячи двадцать шестого года десять тридцать'),
        ('в 2026 году', 'в две тысячи двадцать шестом году'),
    ],
    'диапазоны, единицы, порядковые': [
        ('3–5', 'от трёх до пяти'),
        ('3-5 минут', 'от трёх до пяти минут'),
        ('10-20%', 'от десяти до двадцати процентов'),
        ('в 3-5 раз', 'в три – пять раз'),
        ('10:00-12:00', 'от десяти часов до двенадцати часов'),
        ('350ms', 'триста пятьдесят миллисекунд'),
        ('1.5 GB', 'один точка пять гигабайта'),
        ('400K токенов', 'четыреста тысяч токенов'),
        ('7B модель', 'семь миллиардов модель'),
        ('16px', 'шестнадцать пикселей'),
        ('60 fps', 'шестьдесят кадров в секунду'),
        ('100 Mbps', 'сто мегабит в секунду'),
        ('25 °C', 'двадцать пять градусов цельсия'),
        ('-5°C', 'минус пять градусов цельсия'),
        ('1-й', 'первый'),
        ('2-я', 'вторая'),
        ('3-го', 'третьего'),
        ('21-е', 'двадцать первое'),
        ('1st, 2nd, 3rd, 4th', 'первый, второй, третий, четвёртый'),
    ],
    'согласование': [
        ('1 секунда, 2 секунды, 5 секунд', 'одна секунда, две секунды, пять секунд'),
        ('21 минута', 'двадцать одна минута'),
        ('2 ошибки, 5 ошибок', 'две ошибки, пять ошибок'),
        ('1 сообщение, 3 сообщения', 'одно сообщение, три сообщения'),
        ('до 1 минуты', 'до одной минуты'),
        ('около 3 файлов', 'около трёх файлов'),
        ('2.5 секунды', 'два точка пять секунды'),
    ],
    'символы': [
        ('Tom & Jerry', 'том и джери'),
        ('2 + 2 = 4', 'два плюс два равно четыре'),
        ('50% → 80%', 'пятьдесят процентов в восемьдесят процентов'),
        ('a != b', 'эй не равно би'),
        ('x >= 5', 'экс больше или равно пять'),
        ('a/b', 'эй слэш би'),
        ('TCP/IP', 'ти си пи ай пи'),
        ('3/5 тестов', 'три из пяти тестов'),
        ('24/7', 'двадцать четыре на семь'),
        ('@claude и #42', 'клод и номер сорок два'),
        ('© 2026', 'копирайт две тысячи двадцать шесть'),
        ('25° C', 'двадцать пять градусов цельсия'),
        ('1920x1080', 'одна тысяча девятьсот двадцать на одна тысяча восемьдесят'),
        ('16:9', 'шестнадцать на девять'),
        ('C++ и C#', 'си плюс плюс и си шарп'),
    ],
    'пути, хеши, идентификаторы': [
        ('packages/hive-server/voice/tts-server.py', 'ти ти эс сервер точка пай'),
        ('~/.dis-hive/models/silero_v4_ru.pt', 'силеро ви четыре ру точка пи ти'),
        ('/deploy и /help', 'слэш деплой и слэш хелп'),
        ('коммит a3f9c1e', 'коммит эй три эф девять'),
        ('7a3f9c1e2b4d5f60718293a4b5c6d7e8f9012345', 'коммит семь эй три эф'),
        ('550e8400-e29b-41d4-a716-446655440000', 'идентификатор пять пять ноль и'),
        ('id 123456789012345678', 'ай ди окончание пять шесть семь восемь'),
        ('0xDEADBEEF', 'длинное шестнадцатеричное число'),
        ('https://github.com/foo/bar/pull/12', 'ссылка на гитхаб точка ком'),
        ('me@example.com', 'ми собака экзампл точка ком'),
    ],
    'разметка и эмодзи': [
        ('✅ Готово 🔥', 'готово'),
        ('**важно**: `hub.ts`', 'важно: хаб точка тэ эс'),
        ('<@123456789012345678> привет', 'привет'),
        (':white_check_mark: ок', 'ок'),
        ('[доки](https://example.com) тут', 'доки тут'),
        ('## Итоги\n- один\n- два', 'итоги. один. два'),
    ],
    'смешанные фразы агентов': [
        ('Я закоммитил фикс в fix/tts-numbers, открыл PR #123 и запустил CI: 12 тестов, 0 упало за 2.5s.', 'я закоммитил фикс в фикс слэш ти ти эс намберы, открыл пи эр номер сто двадцать три и запустил си ай: двенадцать тестов, ноль упало за два точка пять секунды.'),
        ('Whisper распознал 6.3 как «шесть три», а docker вообще пропал — баг в Silero v4.', 'виспер распознал шесть точка три как шесть три, а докер вообще пропал – баг в силеро ви четыре.'),
        ('Лимит: 12% недельного и 7% Fable; осталось около 3.5 дня.', 'лимит: двенадцать процентов недельного и семь процентов фейбл; осталось около трёх точка пять дня.'),
        ('Ошибка ECONNREFUSED на localhost:8791, перезапусти dis-hive-tts.', 'ошибка эконрефюзд на локалхост: восемь тысяч семьсот девяносто один, перезапусти дис хайв ти ти эс.'),
        ('Claude Opus 4.7 стоит $15 за 1M токенов, а Sonnet 5.5 — в 5 раз дешевле.', 'клод опус четыре точка семь стоит пятнадцать долларов за один миллион токенов, а сонет пять точка пять – в пять раз дешевле.'),
        ('Сервер упал в 14:05 после deploy, rollback занял 30 мин.', 'сервер упал в четырнадцать ноль пять после деплой, ролбэк занял тридцать минут.'),
        ('Обнови зависимости до v2.1.348 и проверь hub.ts: 3 файла, 2 ошибки.', 'обнови зависимости до ви два точка один точка триста сорок восемь и проверь хаб точка тэ эс: три файла, две ошибки.'),
    ],
    'числа и единицы 2': [
        ('2 часа, 1 час, 5 часов', 'два часа, один час, пять часов'),
        ('через 3 дня', 'через три дня'),
        ('0 файлов', 'ноль файлов'),
        ('до 5 минут', 'до пяти минут'),
        ('от 3 до 5', 'от трёх до пяти'),
        ('100%', 'сто процентов'),
        ('+20 °C', 'плюс двадцать градусов цельсия'),
        ('~10 минут', 'примерно десять минут'),
        ('1_000', 'одна тысяча'),
        ('12:00:30', 'двенадцать ноль ноль тридцать'),
    ],
    'символы 2': [
        ('x^2', 'экс в степени два'),
        ('Q&A', 'кью и эй'),
        ('5*3', 'пять на три'),
        ('#general', 'дженерал'),
    ],
    'разное': [
        ('см. https://x.io/a, ок', 'см. ссылка на экс точка ай оу, ок'),
        ("Docker's и servers", 'докеры и серверы'),
        ('e.g. docker', 'например, докер'),
        ('и т. д.', 'и так далее'),
    ],
}

EN_CASES = [
    ('Привет, мир', 'privet, mir'),
    ('docker deploy', 'docker deploy'),
    ('Версия 6.3', 'versiya six point three'),
    ('v2.1.348', 'vee two point one point three hundred forty eight'),
    ('6.3', 'six point three'),
    ('12:30', 'twelve thirty'),
    ('9:05 pm', 'nine oh five pee em'),
    ('12:00', "twelve o'clock"),
    ('2026-12-14', 'december fourteenth, twenty twenty six'),
    ('1st 2nd 3rd 21st', 'first second third twenty first'),
    ('$5.50', 'five dollars fifty cents'),
    ('15%', 'fifteen percent'),
    ('3–5 minutes', 'three to five minutes'),
    ('400K tokens', 'four hundred thousand tokens'),
    ('2 GB and 350 ms', 'two gigabytes and three hundred fifty milliseconds'),
    ('50% → 80%', 'fifty percent to eighty percent'),
    ('API, JSON, SQL, URL, GPU', 'ay pee eye, jason, sequel, you are el, gee pee you'),
    ('hub.ts and user_service.py', 'hub dot tee ess and user service dot pie'),
    ('getUserById', 'get user by id'),
    ('packages/hive-server/voice/tts-server.py', 'tee tee ess server dot pie'),
    ('a3f9c1e', 'commit ay three eff nine'),
    ('me@example.com', 'me at example dot com'),
    ('https://github.com/foo/bar', 'link to git hub dot com'),
    ('Tom & Jerry + cat = ❤️', 'tom and jerry plus cat equals'),
    ('x != y && z >= 4', 'ex is not equal to why and zee is at least four'),
    ('-5°C and ~10 min', 'minus five degrees celsius and about ten minutes'),
    ('1 second, 2 seconds', 'one second, two seconds'),
    ('Я сделал deploy на staging: 12 тестов за 2.5s.', 'ya sdelal deploy na staging: twelve testov za two point five seconds.'),
    ('The agent merged PR #123 in 350 ms, 99.9% uptime.', 'the agent merged pee are number one hundred twenty three in three hundred fifty milliseconds, ninety nine point nine percent uptime.'),
    ('Version 2.1 costs $15 for 1M tokens, 5x cheaper.', 'version two point one costs fifteen dollars for one million tokens, five times cheaper.'),
    ("don't, can't, it's, user's", "don't, can't, it's, user's"),
    ('0.5', 'zero point five'),
    ('1 file, 2 files', 'one file, two files'),
    ('12:00 pm', 'twelve pee em'),
    ('3/5 tests', 'three of five tests'),
    ('24/7', 'twenty four seven'),
    ('A/B test', 'ay bee test'),
]

class TestRussianTables(unittest.TestCase):
    def test_tables(self):
        for group, cases in RU_GROUPS.items():
            for text, expected in cases:
                with self.subTest(group=group, text=text):
                    self.assertEqual(ru(text), expected)


class TestEnglishTable(unittest.TestCase):
    def test_table(self):
        for text, expected in EN_CASES:
            with self.subTest(text=text):
                self.assertEqual(en(text), expected)


class TestStress(unittest.TestCase):
    def test_stress_marks_before_vowel(self):
        self.assertEqual(speakable("docker", "ru"), "д+окер")
        self.assertEqual(speakable("deploy", "ru"), "депл+ой")
        self.assertEqual(speakable("API", "ru"), "эй пи +ай")

    def test_no_stress_in_english(self):
        self.assertNotIn("+", speakable("docker deploy API 1+1", "en"))

    def test_stress_only_before_cyrillic_vowel(self):
        for text, _ in [c for cases in RU_GROUPS.values() for c in cases]:
            out = speakable(text, "ru")
            for m in re.finditer(r"\+(.?)", out):
                self.assertIn(m.group(1), "аеёиоуыэюя", (text, out))


class TestAlphabetInvariant(unittest.TestCase):
    """The model silently drops everything outside its alphabet: none of it may be in the output."""

    def test_all_table_cases(self):
        for cases in RU_GROUPS.values():
            for text, _ in cases:
                with self.subTest(lang="ru", text=text):
                    self.assertLessEqual(set(speakable(text, "ru")), ALPHA_RU)
        for text, _ in EN_CASES:
            with self.subTest(lang="en", text=text):
                self.assertLessEqual(set(speakable(text, "en")), ALPHA_EN)

    def test_ru_has_no_latin_or_digits(self):
        out = speakable("docker 6.3 v2.1.348 hub.ts $5 12:30 3-5 50% 1st C++", "ru")
        self.assertIsNone(re.search(r"[a-z0-9]", out))

    def test_en_has_no_cyrillic_or_digits(self):
        out = speakable("Привет docker 6.3 и ёлка 2 секунды 12:30", "en")
        self.assertIsNone(re.search(r"[а-яё0-9]", out))

    def test_word_never_disappears(self):
        rnd = random.Random(11)
        for _ in range(400):
            word = "".join(rnd.choice("abcdefghijklmnopqrstuvwxyz") for _ in range(rnd.randint(1, 12)))
            for lang in ("ru", "en"):
                self.assertTrue(speakable(word, lang).strip(), (lang, word))

    def test_numbers_never_disappear(self):
        for n in ("0", "7", "10", "100", "99999", "1234567890123", "12.5", "0.001", "007"):
            for lang in ("ru", "en"):
                self.assertTrue(speakable(n, lang).strip(), (lang, n))

    def test_random_garbage_stays_in_alphabet(self):
        rnd = random.Random(5)
        pool = list("abcXYZ019 ._-/\\:;,!?@#$%^&*()[]{}<>=+~|`'\"\n\t→✅🔥éñ中€°½…—×№αμ٣１") + ["docker", "6.3", "12:30", "3-5", "hub.ts"]
        for _ in range(600):
            text = "".join(rnd.choice(pool) for _ in range(rnd.randint(1, 50)))
            for lang, alpha in (("ru", ALPHA_RU), ("en", ALPHA_EN)):
                out = speakable(text, lang)
                self.assertLessEqual(set(out), alpha, (lang, text, out))


class TestSentenceSafety(unittest.TestCase):
    """The caller splits text at [.!?…]: no dots may remain inside numbers and names."""

    def test_no_dot_inside_numbers_and_names(self):
        for text in ("6.3", "v2.1.348", "3.14159", "hub.ts", "14.12.2026", "10.0.0.1", "$5.50", "node.js"):
            for lang in ("ru", "en"):
                self.assertNotIn(".", speakable(text, lang), (lang, text))

    def test_abbreviation_does_not_split_sentence(self):
        self.assertEqual(ru("e.g. docker"), "например, докер")
        self.assertEqual(ru("5 тыс. руб. в месяц"), "пять тысяч рублей в месяц")

    def test_empty_and_decoration_only(self):
        for text in ("", "   ", "🔥🔥🔥", "...", "-", "✅"):
            self.assertEqual(speakable(text, "ru"), "")
            self.assertEqual(speakable(text, "en"), "")

    def test_unknown_lang_falls_back_to_ru(self):
        self.assertEqual(speakable("docker", "de"), speakable("docker", "ru"))
        self.assertEqual(speakable("docker", "en-US"), speakable("docker", "en"))


class TestAgreement(unittest.TestCase):
    def test_percent_forms(self):
        for n, word in ((1, "процент"), (2, "процента"), (4, "процента"), (5, "процентов"),
                        (11, "процентов"), (21, "процент"), (22, "процента"), (100, "процентов")):
            self.assertTrue(ru(f"{n}%").endswith(word), (n, ru(f"{n}%")))

    def test_feminine_units(self):
        self.assertEqual(ru("2 секунды"), "две секунды")
        self.assertEqual(ru("1 минута"), "одна минута")
        self.assertEqual(ru("22 минуты"), "двадцать две минуты")
        self.assertEqual(ru("2 sec"), "две секунды")
        self.assertEqual(ru("1 min"), "одна минута")

    def test_masculine_and_neuter(self):
        self.assertEqual(ru("2 часа"), "два часа")
        self.assertEqual(ru("2 ms"), "две миллисекунды")
        self.assertEqual(ru("1 сообщение"), "одно сообщение")

    def test_genitive_after_preposition(self):
        self.assertEqual(ru("до 2 минут"), "до двух минут")
        self.assertEqual(ru("от 1 до 3 файлов"), "от одного до трёх файлов")

    def test_english_plural(self):
        self.assertEqual(en("1 second, 2 seconds, 0 seconds"), "one second, two seconds, zero seconds")
        self.assertEqual(en("2.5 seconds"), "two point five seconds")


if __name__ == "__main__":
    unittest.main()

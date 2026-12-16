#!/usr/bin/env python3
"""dis-hive TTS: превращает любой текст агента в произносимый голосом Silero.

    speakable(text, lang) -> str        lang: 'ru' | 'en'

Модели Silero молча выбрасывают всё, чего нет в их алфавите:
  silero_v4_ru:  _~|!+,-.:;?а-яё–…   (ни латиницы, ни цифр)
  silero_v3_en:  _~| !"',-.:;?a-z     (ни цифр, ни кириллицы)
Поэтому на выходе только эти символы: слово или число не может пропасть молча.

  ru: английские слова -> кириллица как их произносят русскоязычные разработчики
      (словарь + правила чтения незнакомых слов), аббревиатуры, числа с согласованием.
  en: кириллица -> латиница, числа и символы -> слова.

Только стандартная библиотека. Знак `+` перед гласной на выходе (ru) - ударение Silero.
"""
from __future__ import annotations

import re
import unicodedata

__all__ = ["speakable"]

# Внутренняя метка ударения (чтобы '+' из словаря не спутался с символом плюс).
# На выходе (ru) превращается в '+' перед гласной, в en удаляется.
ST = ""

# ---------------------------------------------------------------------------
# Числа: русский
# ---------------------------------------------------------------------------

_RU_ONES = {
    "m": ["", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"],
    "f": ["", "одна", "две", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"],
    "n": ["", "одно", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"],
}
_RU_TEENS = ["десять", "одиннадцать", "двенадцать", "тринадцать", "четырнадцать", "пятнадцать",
             "шестнадцать", "семнадцать", "восемнадцать", "девятнадцать"]
_RU_TENS = ["", "", "двадцать", "тридцать", "сорок", "пятьдесят", "шестьдесят", "семьдесят",
            "восемьдесят", "девяносто"]
_RU_HUND = ["", "сто", "двести", "триста", "четыреста", "пятьсот", "шестьсот", "семьсот",
            "восемьсот", "девятьсот"]
_RU_G_ONES = {
    "m": ["", "одного", "двух", "трёх", "четырёх", "пяти", "шести", "семи", "восьми", "девяти"],
    "f": ["", "одной", "двух", "трёх", "четырёх", "пяти", "шести", "семи", "восьми", "девяти"],
    "n": ["", "одного", "двух", "трёх", "четырёх", "пяти", "шести", "семи", "восьми", "девяти"],
}
_RU_G_TEENS = ["десяти", "одиннадцати", "двенадцати", "тринадцати", "четырнадцати", "пятнадцати",
               "шестнадцати", "семнадцати", "восемнадцати", "девятнадцати"]
_RU_G_TENS = ["", "", "двадцати", "тридцати", "сорока", "пятидесяти", "шестидесяти", "семидесяти",
              "восьмидесяти", "девяноста"]
_RU_G_HUND = ["", "ста", "двухсот", "трёхсот", "четырёхсот", "пятисот", "шестисот", "семисот",
              "восьмисот", "девятисот"]
# (им. ед., род. ед., род. мн., род)
_RU_GROUPS = [
    None,
    ("тысяча", "тысячи", "тысяч", "f"),
    ("миллион", "миллиона", "миллионов", "m"),
    ("миллиард", "миллиарда", "миллиардов", "m"),
    ("триллион", "триллиона", "триллионов", "m"),
]
_RU_DIGITS = ["ноль", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"]


def ru_count_form(n: int, gen: bool = False, frac: bool = False) -> int:
    """Форма существительного после числа: 0 = им. ед. (1 минута), 1 = род. ед. (2 минуты),
    2 = род. мн. (5 минут). gen=True: само число стоит в родительном (до 1 минуты, до 5 минут).
    Дробное число (2.5) всегда требует род. ед. (2.5 секунды)."""
    if frac:
        return 1
    n = abs(int(n))
    last, last2 = n % 10, n % 100
    if last == 1 and last2 != 11:
        return 1 if gen else 0
    if gen:
        return 2
    if 2 <= last <= 4 and not 12 <= last2 <= 14:
        return 1
    return 2


def _ru_triple(n: int, gender: str, gen: bool) -> list[str]:
    words: list[str] = []
    h, r = divmod(n, 100)
    if h:
        words.append((_RU_G_HUND if gen else _RU_HUND)[h])
    if 10 <= r < 20:
        words.append((_RU_G_TEENS if gen else _RU_TEENS)[r - 10])
    else:
        t, o = divmod(r, 10)
        if t:
            words.append((_RU_G_TENS if gen else _RU_TENS)[t])
        if o:
            words.append((_RU_G_ONES if gen else _RU_ONES)[gender][o])
    return words


def ru_digits(s: str) -> str:
    return " ".join(_RU_DIGITS[int(c)] for c in s if c.isdigit())


def ru_cardinal(n: int, gender: str = "m", gen: bool = False) -> str:
    """Количественное числительное: 21, 'f' -> 'двадцать одна'; gen=True -> родительный падеж."""
    n = int(n)
    if n < 0:
        return "минус " + ru_cardinal(-n, gender, gen)
    if n == 0:
        return "ноля" if gen else "ноль"
    if n >= 10 ** 15:
        return ru_digits(str(n))
    groups: list[int] = []
    m = n
    while m:
        groups.append(m % 1000)
        m //= 1000
    parts: list[str] = []
    for idx in range(len(groups) - 1, -1, -1):
        g = groups[idx]
        if not g:
            continue
        if idx == 0:
            parts += _ru_triple(g, gender, gen)
        else:
            nom, gsg, gpl, gg = _RU_GROUPS[idx]
            parts += _ru_triple(g, gg, gen)
            parts.append((nom, gsg, gpl)[ru_count_form(g, gen)])
    return " ".join(parts)


# Порядковые: основа последнего слова
_RU_ORD_STEM = {
    "один": "перв", "два": "втор", "три": "трет", "четыре": "четвёрт", "пять": "пят",
    "шесть": "шест", "семь": "седьм", "восемь": "восьм", "девять": "девят", "десять": "десят",
    "одиннадцать": "одиннадцат", "двенадцать": "двенадцат", "тринадцать": "тринадцат",
    "четырнадцать": "четырнадцат", "пятнадцать": "пятнадцат", "шестнадцать": "шестнадцат",
    "семнадцать": "семнадцат", "восемнадцать": "восемнадцат", "девятнадцать": "девятнадцат",
    "двадцать": "двадцат", "тридцать": "тридцат", "сорок": "сороков", "пятьдесят": "пятидесят",
    "шестьдесят": "шестидесят", "семьдесят": "семидесят", "восемьдесят": "восьмидесят",
    "девяносто": "девяност", "сто": "сот", "двести": "двухсот", "триста": "трёхсот",
    "четыреста": "четырёхсот", "пятьсот": "пятисот", "шестьсот": "шестисот", "семьсот": "семисот",
    "восемьсот": "восьмисот", "девятьсот": "девятисот", "ноль": "нулев",
}
_RU_ORD_OY = {"втор", "шест", "седьм", "восьм", "сороков", "нулев"}  # в м.р. им.: -ой (второй)
_ORD_HARD = {
    "m_nom": "ый", "f_nom": "ая", "n_nom": "ое", "pl_nom": "ые", "m_gen": "ого", "f_gen": "ой",
    "pl_gen": "ых", "m_dat": "ому", "f_dat": "ой", "pl_dat": "ым", "m_ins": "ым", "f_ins": "ой",
    "pl_ins": "ыми", "m_prep": "ом", "f_prep": "ой", "pl_prep": "ых", "f_acc": "ую",
}
_ORD_SOFT = {  # третий
    "m_nom": "ий", "f_nom": "ья", "n_nom": "ье", "pl_nom": "ьи", "m_gen": "ьего", "f_gen": "ьей",
    "pl_gen": "ьих", "m_dat": "ьему", "f_dat": "ьей", "pl_dat": "ьим", "m_ins": "ьим",
    "f_ins": "ьей", "pl_ins": "ьими", "m_prep": "ьем", "f_prep": "ьей", "pl_prep": "ьих",
    "f_acc": "ью",
}
_RU_MAG_ORD = ["", "тысячн", "миллионн", "миллиардн", "триллионн"]


def _ord_ending(stem: str, form: str) -> str:
    if stem == "трет":
        return stem + _ORD_SOFT[form]
    if form == "m_nom" and stem in _RU_ORD_OY:
        return stem + "ой"
    return stem + _ORD_HARD[form]


def ru_ordinal(n: int, form: str = "m_nom") -> str:
    """Порядковое числительное: (21, 'm_nom') -> 'двадцать первый'; форма = род_падеж."""
    n = int(n)
    if n == 0:
        return _ord_ending("нулев", form)
    if n >= 10 ** 15:
        return ru_digits(str(n))
    low = 0  # самая младшая непустая группа из трёх цифр
    while (n // 1000 ** low) % 1000 == 0:
        low += 1
    if low > 0:  # круглое тысячное/миллионное: «двухтысячный»
        g = (n // 1000 ** low) % 1000
        head = n - g * 1000 ** low
        prefix = "" if g == 1 else ru_cardinal(g, "f", gen=True).replace(" ", "")
        word = _ord_ending(prefix + _RU_MAG_ORD[low], form)
        return ((ru_cardinal(head) + " ") if head else "") + word
    tokens = ru_cardinal(n).split()
    tokens[-1] = _ord_ending(_RU_ORD_STEM[tokens[-1]], form)
    return " ".join(tokens)


_ORD_SUFFIX_FORMS = {
    "й": "m_nom", "ый": "m_nom", "ий": "m_nom", "я": "f_nom", "ая": "f_nom", "е": "n_nom",
    "ое": "n_nom", "ые": "pl_nom", "ие": "pl_nom", "го": "m_gen", "ого": "m_gen", "его": "m_gen",
    "му": "m_dat", "ому": "m_dat", "ым": "m_ins", "ом": "m_prep", "м": "m_ins", "х": "pl_gen",
    "ых": "pl_gen", "ую": "f_acc", "ю": "f_acc", "ой": "f_gen", "ей": "f_gen", "ыми": "pl_ins",
    "ими": "pl_ins",
}


# ---------------------------------------------------------------------------
# Числа: английский
# ---------------------------------------------------------------------------

_EN_ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
            "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen",
            "eighteen", "nineteen"]
_EN_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
_EN_GROUPS = ["", "thousand", "million", "billion", "trillion"]
_EN_ORD_IRREG = {"one": "first", "two": "second", "three": "third", "five": "fifth",
                 "eight": "eighth", "nine": "ninth", "twelve": "twelfth", "zero": "zeroth"}


def en_digits(s: str) -> str:
    return " ".join(_EN_ONES[int(c)] for c in s if c.isdigit())


def en_cardinal(n: int) -> str:
    n = int(n)
    if n < 0:
        return "minus " + en_cardinal(-n)
    if n == 0:
        return "zero"
    if n >= 10 ** 15:
        return en_digits(str(n))
    groups: list[int] = []
    m = n
    while m:
        groups.append(m % 1000)
        m //= 1000
    parts: list[str] = []
    for idx in range(len(groups) - 1, -1, -1):
        g = groups[idx]
        if not g:
            continue
        h, r = divmod(g, 100)
        if h:
            parts += [_EN_ONES[h], "hundred"]
        if r < 20:
            if r:
                parts.append(_EN_ONES[r])
        else:
            t, o = divmod(r, 10)
            parts.append(_EN_TENS[t])
            if o:
                parts.append(_EN_ONES[o])
        if idx:
            parts.append(_EN_GROUPS[idx])
    return " ".join(parts)


def en_ordinal(n: int) -> str:
    tokens = en_cardinal(n).split()
    w = tokens[-1]
    if w in _EN_ORD_IRREG:
        w = _EN_ORD_IRREG[w]
    elif w.endswith("y"):
        w = w[:-1] + "ieth"
    else:
        w += "th"
    tokens[-1] = w
    return " ".join(tokens)


# ---------------------------------------------------------------------------
# Словарь: английские слова -> как их читают русскоязычные разработчики.
# Формат строки: слово|чтение. '+' перед гласной - ударение (Silero понимает его сам).
# ---------------------------------------------------------------------------

_RU_DICT_TEXT = """
git|гит
github|гит+хаб
gitlab|гит+лаб
gitea|гит+и
bitbucket|бит+баккет
gitignore|гит игн+ор
docker|д+окер
dockerfile|д+окерфайл
compose|к+омпоуз
container|конт+ейнер
containers|конт+ейнеры
image|+имидж
images|+имиджи
deploy|депл+ой
deploys|депл+ои
deployed|депл+ойд
deploying|депл+ойинг
deployment|депл+оймент
redeploy|редепл+ой
commit|к+оммит
commits|к+оммиты
committed|к+оммитед
committing|к+оммитинг
amend|ам+енд
merge|мёрдж
merged|мёрджд
merging|мёрджинг
rebase|реб+ейз
rebased|реб+ейзд
pull|пулл
push|пуш
pushed|пушт
pushing|п+ушинг
request|рекв+ест
requests|рекв+есты
branch|бр+анч
branches|бр+анчи
main|м+ейн
master|м+астер
origin|+ориджин
upstream|апстр+им
downstream|даунстр+им
worktree|в+орктри
worktrees|в+орктри
fork|форк
forks|форки
clone|клон
cloned|клонд
checkout|ч+екаут
stash|ст+эш
diff|дифф
patch|п+атч
hotfix|х+отфикс
release|рел+из
releases|рел+изы
released|рел+изд
tag|тэг
tags|тэги
issue|+ишью
issues|+ишью
review|рев+ью
reviews|рев+ью
reviewer|рев+ьюер
lint|линт
linter|л+интер
build|билд
builds|билды
built|билт
rebuild|реб+илд
test|тест
tests|тесты
tested|т+естед
testing|т+естинг
spec|спек
unit|ю+нит
mock|мок
mocks|моки
stub|стаб
fixture|ф+иксчер
coverage|к+овередж
pipeline|п+айплайн
workflow|в+еркфлоу
runner|р+аннер
job|джоб
jobs|джобы
cron|крон
daemon|д+емон
service|с+ервис
services|с+ервисы
server|с+ервер
servers|с+ерверы
client|кл+иент
clients|кл+иенты
frontend|фронт+энд
backend|б+экэнд
fullstack|фулст+эк
front|фронт
back|бэк
end|энд
repo|р+епо
repos|р+епо
repository|репоз+иторий
monorepo|м+онорепо
python|п+айтон
typescript|т+айпскрипт
javascript|дж+аваскрипт
node|нод
nodejs|нод джей эс
node.js|нод джей эс
deno|д+ено
bun|бан
npm|эн пи эм
pnpm|пи эн пи эм
yarn|ярн
npx|эн пи экс
pip|пип
venv|в+енв
brew|брю
homebrew|х+оумбрю
react|ре+акт
vue|вью
angular|+ангуляр
svelte|свелт
next|некст
nextjs|некст джей эс
tailwind|т+ейлвинд
webpack|вебп+ак
vite|вит
eslint|и эс л+инт
prettier|пр+иттир
babel|б+ейбл
rust|раст
golang|г+олэнг
go|го
java|дж+ава
kotlin|к+отлин
swift|свифт
ruby|р+уби
perl|перл
lua|л+уа
bash|баш
shell|шелл
powershell|п+ауэршелл
terminal|т+ерминал
tmux|ти макс
vim|вим
neovim|н+иовим
vscode|ви эс код
xcode|икс код
intellij|инт+елли джей
cursor|к+урсор
sudo|с+удо
grep|грэп
sed|сэд
curl|керл
wget|в+игет
chmod|чм+од
postgres|п+остгрес
postgresql|п+остгрес
mysql|май эс кью +эл
sqlite|эс кью эл +айт
redis|р+едис
mongodb|м+онго ди би
mongo|м+онго
kafka|к+афка
rabbitmq|р+эббит эм кью
elasticsearch|эл+астиксёрч
clickhouse|кл+ик х+аус
supabase|с+упабейс
firebase|ф+айербейс
prisma|пр+изма
nginx|+энджин +икс
apache|ап+ач
linux|л+инукс
ubuntu|уб+унту
debian|д+ебиан
macos|мак о эс
mac|мак
windows|в+индоус
ios|ай о эс
android|андр+оид
kubernetes|кубернет+ис
k8s|кубернет+ис
helm|хелм
terraform|т+ерраформ
ansible|+ансибл
aws|эй дабл ю эс
azure|+эйжер
cloudflare|кл+аудфлэр
vercel|верс+ел
heroku|херо+ку
netlify|н+етлифай
digitalocean|д+иджитал +оушен
grafana|граф+ана
prometheus|пром+етеус
sentry|с+ентри
datadog|д+ейтадог
proxy|пр+окси
webhook|в+ебхук
webhooks|в+ебхуки
websocket|в+ебсокет
websockets|в+ебсокеты
socket|с+окет
endpoint|+эндпоинт
endpoints|+эндпоинты
route|рут
routes|руты
router|р+аутер
routing|р+аутинг
middleware|м+идлвэр
handler|х+эндлер
handlers|х+эндлеры
callback|к+олбэк
promise|пр+омис
async|эй+синк
await|эв+ейт
sync|синк
thread|тред
threads|треды
stream|стрим
streams|стримы
streaming|стр+иминг
buffer|б+уфер
cache|кэш
cached|кэшт
queue|кью
stack|стэк
heap|хип
hash|хэш
token|т+окен
tokens|т+окены
secret|с+икрет
secrets|с+икреты
key|ки
keys|киз
password|п+ассворд
login|л+огин
logout|л+огаут
signup|с+айнап
auth|ос
oauth|оу ос
session|с+ешн
sessions|с+ешны
cookie|к+уки
cookies|к+уки
header|х+едер
headers|х+едеры
payload|п+ейлоуд
response|респ+онс
responses|респ+онсы
timeout|т+аймаут
retry|рет+рай
retries|рет+раи
fallback|ф+олбэк
rollback|р+олбэк
workaround|в+еркэраунд
hack|хак
todo|ту ду
fixme|фикс ми
refactor|реф+актор
refactoring|реф+акторинг
cleanup|кл+инап
setup|с+этап
startup|ст+артап
shutdown|ш+атдаун
restart|рест+арт
reload|рел+оуд
reset|рес+ет
update|апд+ейт
updated|апд+ейтед
updates|апд+ейты
upgrade|+апгрейд
downgrade|д+аунгрейд
install|инст+ол
installed|инст+олд
uninstall|унинст+ол
download|д+аунлоуд
upload|+аплоуд
export|+экспорт
import|+импорт
parse|парс
parser|п+арсер
render|р+ендер
query|кв+ери
queries|кв+ери
schema|сх+ема
migration|миграц+ия
migrations|миграц+ии
database|д+ейтабейс
table|т+ейбл
index|+индекс
bug|баг
bugs|б+аги
debug|деб+аг
debugger|деб+агер
log|лог
logs|логи
logging|л+оггинг
trace|трейс
crash|краш
crashed|крашт
error|+эррор
errors|+эрроры
warning|в+орнинг
warn|ворн
info|+инфо
fail|фейл
failed|фейлд
failure|ф+ейлер
pass|пас
passed|паст
success|сакс+ес
done|дан
ok|ок+ей
okay|ок+ей
exception|икс+епшн
panic|п+аник
claude|клод
anthropic|энтроп+ик
opus|+опус
sonnet|сон+ет
fable|ф+ейбл
haiku|х+айку
codex|к+одекс
openai|+оупен эй ай
gpt|джи пи ти
chatgpt|чат джи пи ти
gemini|дж+емини
llama|л+ама
deepseek|д+ипсик
mistral|мистр+аль
qwen|квен
glm|джи эл эм
whisper|в+испер
silero|сил+еро
ollama|ол+ама
prompt|промпт
prompts|промпты
context|к+онтекст
embedding|эмб+еддинг
embeddings|эмб+еддинги
agent|аг+ент
agents|аг+енты
subagent|сабаг+ент
subagents|сабаг+енты
bot|бот
bots|боты
assistant|асс+истент
chat|чат
model|м+одель
models|м+одели
inference|+инференс
dataset|д+ейтасет
benchmark|б+ентчмарк
discord|дис+корд
dishive|дисх+айв
hive|хайв
hub|хаб
voice|войс
voices|в+ойсы
seat|сит
seats|ситы
pool|пул
channel|кан+ал
channels|кан+алы
guild|гилд
forum|ф+орум
emoji|эм+оджи
mention|м+эншн
role|роль
roles|р+оли
slash|слэш
command|ком+анд
commands|ком+андс
department|департ+мент
departments|департ+менты
manager|м+енеджер
owner|+оунер
admin|адм+ин
admins|адм+ины
user|+юзер
users|+юзеры
username|+юзернейм
profile|пр+офайл
settings|с+еттингс
setting|с+еттинг
dashboard|д+эшборд
widget|в+иджет
plugin|пл+агин
plugins|пл+агины
feature|ф+ича
features|ф+ичи
version|в+ерсия
versions|в+ерсии
beta|б+ета
alpha|+альфа
demo|д+емо
showcase|ш+оукейс
portfolio|портф+олио
pricing|пр+айсинг
plan|план
plans|планы
free|фри
pro|про
premium|пр+емиум
tier|тир
tiers|тиры
trial|тр+иал
billing|б+иллинг
invoice|+инвойс
subscription|сабскр+ипшн
stripe|страйп
paypal|п+ейпал
roadmap|р+оудмэп
backlog|б+эклог
sprint|спринт
scrum|скрам
kanban|к+анбан
jira|дж+ира
notion|н+оушн
slack|слэк
telegram|телегр+амм
figma|ф+игма
linear|л+инеар
youtube|ют+уб
google|г+угл
apple|+эппл
microsoft|м+айкрософт
amazon|+амазон
nvidia|эн+видиа
intel|+интел
twitch|твич
steam|стим
xbox|+иксбокс
playstation|плейст+ейшн
minecraft|м+айнкрафт
boss|босс
level|л+евел
quest|квест
loot|лут
raid|рейд
buff|бафф
nerf|нерф
skill|скилл
mana|м+ана
spawn|спаун
lag|лаг
ping|пинг
fps|эф пи эс
npc|эн пи си
gg|джи джи
pvp|пи ви пи
pve|пи ви и
gamer|г+еймер
game|гейм
games|геймс
gameplay|г+ейм плей
streamer|стр+имер
player|пл+еер
players|пл+еерс
an|эн
the|зе
and|энд
or|ор
of|ов
to|ту
in|ин
on|он
at|эт
for|фор
from|фром
with|виз
without|виз+аут
is|из
are|ар
was|воз
were|вёр
be|би
been|бин
by|бай
it|ит
its|итс
this|зис
that|зэт
these|зиз
those|зоуз
you|ю
your|юр
we|ви
our|+ауэр
i|ай
me|ми
my|май
he|хи
she|ши
they|зей
them|зем
not|нот
no|ноу
yes|есс
all|ол
any|+эни
can|кэн
will|вилл
just|джаст
as|эз
if|иф
else|элс
then|зен
when|вен
what|ват
how|хау
why|вай
where|вэр
who|ху
which|вич
hello|хэл+ло
readme|рид+ми
nasa|н+аса
everyone|+эвриван
here|хир
general|дж+енерал
localhost|л+окалхост
cannot|кэннот
staging|ст+ейджинг
stage|стейдж
production|прод+акшн
prod|прод
feat|фит
localization|локализ+ейшн
scheduler|ск+едьюлер
orchestrator|орк+естрейтор
mutex|мь+ютекс
deadlock|дэдл+ок
gateway|г+ейтвей
way|вей
avatar|ав+атар
timestamp|т+аймстэмп
timeline|т+аймлайн
filename|ф+айлнейм
lifecycle|л+айфсайкл
bytecode|б+айткоуд
placeholder|пл+ейсхолдер
business|б+изнес
people|п+ипл
architecture|+аркитектчер
leaderboard|л+идерборд
serverless|с+ервролес
sandbox|с+эндбокс
onboarding|+онбординг
tutorial|тьют+ориал
checkpoint|ч+екпойнт
snapshot|сн+эпшот
artifact|+артифакт
manifest|м+анифест
namespace|н+еймспейс
throttle|тр+отл
debounce|деб+аунс
tokenizer|т+окенайзер
serializer|с+ериалайзер
iterator|+итератор
generator|дж+енератор
latency|л+ейтенси
bandwidth|б+эндвидс
throughput|тр+упут
uuid|ю ю ай ди
guid|гуид
example|экз+ампл
examples|экз+амплы
hi|хай
hey|хэй
please|плиз
thanks|сэнкс
thank|сэнк
sorry|с+орри
new|нью
old|олд
open|+оупен
close|клоуз
start|старт
stop|стоп
run|ран
running|р+аннинг
get|гет
set|сет
add|эдд
remove|рим+ув
delete|дел+ит
create|криэйт
edit|+эдит
save|сейв
load|лоуд
read|рид
write|райт
file|файл
files|файлы
folder|ф+олдер
path|пас
name|нейм
text|текст
data|д+ейта
code|код
fix|фикс
fixed|фикст
fixes|ф+иксы
change|чейндж
changes|ч+ейнджес
changed|чейнджд
note|ноут
notes|ноутс
true|тру
false|фолс
null|нулл
none|нон
undefined|андеф+айнд
void|войд
string|стринг
number|н+амбер
boolean|б+улиан
array|эрр+ей
object|+обджект
function|ф+анкшн
class|класс
method|м+етод
variable|в+эриабл
type|тайп
types|тайпс
interface|+интерфейс
module|м+одуль
package|п+экидж
packages|п+экиджи
library|л+айбрари
framework|фр+еймворк
dependency|депэнд+енси
dependencies|депэнд+енсис
ru|ру
en|эн
e.g|нап+ример
i.e|то есть
etc|и так далее
vs|против
dont|доунт
doesnt|д+азнт
cant|кэнт
wont|воунт
isnt|+изнт
arent|арнт
its|итс
im|айм
lets|летс
thats|зэтс
whats|уотс
k8s|кубернет+ис
b2b|би ту би
b2c|би ту си
e2e|и ту и
p2p|пи ту пи
i18n|интернационализ+ация
l10n|локализ+ация
a11y|доступн+ость
ipv4|ай пи ви четыре
ipv6|ай пи ви шесть
x86|икс в+осемьдесят шесть
x64|икс ш+естьдесят четыре
3d|три ди
2d|два ди
2fa|ту эф эй
iphone|+айфон
ipad|+айпэд
youtube.com|ют+уб ком
openrouter|+оупенр+аутер
huggingface|х+агинг фейс
pytorch|п+айторч
torch|торч
tensorflow|т+ензорфлоу
numpy|н+ампай
pandas|п+андас
jupyter|дж+упитер
ffmpeg|эф эф эм п+эг
langchain|л+энгчейн
rag|рэг
mcp|эм си пи
acp|эй си пи
tts|ти ти эс
stt|эс ти ти
llm|эл эл эм
cpu|си пи ю
gpu|джи пи ю
"""

# Аббревиатуры, у которых есть особое чтение. Остальные из 2-3 заглавных букв читаются по буквам.
_RU_ACRO_TEXT = """
url|у эр эл
uri|ю эр ай
json|дж+ейсон
yaml|я+мл
yml|я+мл
toml|т+омл
ascii|+аски
regex|р+егэкс
saas|сас
paas|пас
ram|рам
rom|ром
lan|лан
wifi|вай фай
wasm|в+азм
oauth|оу ос
cors|корс
gui|г+уи
crud|крад
rest|рэст
mime|майм
devops|д+евопс
ops|опс
dev|дев
gif|гиф
jpeg|дж+ейпег
jpg|дж+ейпег
ok|ок+ей
api|эй пи +ай
faq|фак
asap|эй сэп
eta|+эта
sql|эс кью +эл
html|эйч ти эм +эл
css|си эс +эс
http|эйч ти ти пи
https|эйч ти ти пи +эс
ssh|эс эс +эйч
ssl|эс эс +эл
tls|ти эл +эс
cli|си эл +ай
ui|ю +ай
ux|ю +экс
ai|эй +ай
os|оу +эс
ci|си +ай
cd|си +ди
pr|пи +эр
id|ай +ди
it|ай +ти
us|ю +эс
sdk|эс ди +кей
ide|ай ди +и
llm|эл эл +эм
tts|ти ти +эс
stt|эс ти +ти
npm|эн пи +эм
usb|ю эс +би
ssd|эс эс +ди
cpu|си пи +ю
gpu|джи пи +ю
vpn|ви пи +эн
dns|ди эн +эс
cdn|си ди +эн
tcp|ти си +пи
udp|ю ди +пи
ip|ай +пи
pdf|пи ди +эф
png|пи эн +джи
svg|эс ви +джи
xml|икс эм +эл
csv|си эс +ви
cd|си +ди
"""

# Буквы: как называют по-английски (ru) и слова для spell-out (en)
_RU_LETTERS = {
    "a": "эй", "b": "би", "c": "си", "d": "ди", "e": "и", "f": "эф", "g": "джи", "h": "эйч",
    "i": "ай", "j": "джей", "k": "кей", "l": "эл", "m": "эм", "n": "эн", "o": "оу", "p": "пи",
    "q": "кью", "r": "эр", "s": "эс", "t": "ти", "u": "ю", "v": "ви", "w": "дабл ю", "x": "экс",
    "y": "уай", "z": "зэд",
}
_RU_CYR_LETTERS = {
    "а": "а", "б": "бэ", "в": "вэ", "г": "гэ", "д": "дэ", "е": "е", "ё": "ё", "ж": "жэ",
    "з": "зэ", "и": "и", "й": "и краткое", "к": "ка", "л": "эль", "м": "эм", "н": "эн", "о": "о",
    "п": "пэ", "р": "эр", "с": "эс", "т": "тэ", "у": "у", "ф": "эф", "х": "ха", "ц": "цэ",
    "ч": "чэ", "ш": "ша", "щ": "ща", "ъ": "твёрдый знак", "ы": "ы", "ь": "мягкий знак",
    "э": "э", "ю": "ю", "я": "я",
}
_EN_LETTERS = {
    "a": "ay", "b": "bee", "c": "see", "d": "dee", "e": "ee", "f": "eff", "g": "gee",
    "h": "aitch", "i": "eye", "j": "jay", "k": "kay", "l": "el", "m": "em", "n": "en", "o": "oh",
    "p": "pee", "q": "cue", "r": "are", "s": "ess", "t": "tee", "u": "you", "v": "vee",
    "w": "double you", "x": "ex", "y": "why", "z": "zee",
}

# Английский: слова, которые модель silero_v3_en читает неверно, - подмена на «как слышится»
_EN_RESPELL_TEXT = """
github|git hub
gitlab|git lab
git|git
nginx|engine ex
kubernetes|koo ber net ees
k8s|koo ber net ees
postgres|post gress
postgresql|post gress que el
sqlite|ess que el lite
mysql|my ess que el
json|jason
yaml|yammel
yml|yammel
toml|tom el
sql|sequel
ascii|ass key
regex|reg ex
sudo|sue doo
gui|gooey
wifi|why fye
oauth|oh auth
cors|corz
saas|sass
paas|pass
devops|dev ops
localhost|local host
stdin|standard in
stdout|standard out
stderr|standard error
vue|view
vite|veet
deno|dee no
golang|go lang
ollama|oh llama
llama|lama
qwen|chwen
deepseek|deep seek
openai|open ay eye
chatgpt|chat gee pee tee
claude|clawed
opus|oh pus
haiku|high koo
gemini|jem in eye
silero|sill air oh
dishive|dis hive
linux|lin ucks
ubuntu|oo boon too
debian|deb ee an
macos|mac oh ess
ios|eye oh ess
dockerfile|docker file
redis|red iss
grafana|gra fan ah
prometheus|pro mee thee us
readme|read me
nodejs|node j s
node.js|node j s
ipv4|eye pee vee four
ipv6|eye pee vee six
e.g|for example
i.e|that is
etc|et cetera
vs|versus
tts|tee tee ess
url|you are el
uri|you are eye
api|ay pee eye
ok|okay
pytorch|pie torch
numpy|num pie
pandas|pan das
jupyter|joo pit er
ffmpeg|eff eff em peg
langchain|lang chain
huggingface|hugging face
hotfix|hot fix
frontend|front end
backend|back end
username|user name
webhook|web hook
websocket|web socket
workflow|work flow
worktree|work tree
repo|ree poe
repos|ree poes
async|a sync
config|con fig
configs|con figs
env|en vee
pr|pee are
prs|pee ares
cron|cron
tmux|tee mux
vim|vim
neovim|nee oh vim
"""

# Расширения файлов: как произносят после «точка»
_RU_EXT_TEXT = """
ts|тэ эс
tsx|тэ эс икс
js|джей эс
jsx|джей эс икс
mjs|эм джей эс
cjs|си джей эс
py|пай
pyc|пай си
md|эм ди
mdx|эм ди икс
json|джейсон
jsonl|джейсон эл
yml|ямл
yaml|ямл
toml|томл
sh|эс эйч
zsh|зэд эс эйч
bash|баш
html|эйч ти эм эл
css|си эс эс
scss|эс си эс эс
sql|эс кью эл
txt|тэ экс тэ
env|энв
log|лог
pt|пи ти
pth|пи ти эйч
wav|вэв
mp3|эм пи три
mp4|эм пи четыре
png|пи эн джи
jpg|джей пег
jpeg|джей пег
gif|гиф
svg|эс ви джи
pdf|пи ди эф
lock|лок
go|го
rs|эр эс
java|джава
kt|кей ти
swift|свифт
c|си
h|эйч
cpp|си пи пи
rb|эр би
php|пи эйч пи
xml|икс эм эл
csv|си эс ви
zip|зип
gz|джи зет
tar|тар
ini|ини
cfg|конфиг
conf|конф
plist|пи лист
db|ди би
sqlite|эс кью лайт
bin|бин
exe|экзэ
dll|ди эл эл
so|эс оу
dmg|ди эм джи
app|эпп
com|ком
org|орг
net|нет
io|ай оу
dev|дев
ru|ру
ai|эй ай
co|ко
me|ми
gg|джи джи
tv|ти ви
xyz|икс уай зэд
uk|ю кей
de|ди и
eu|и ю
us|ю эс
"""

# ---------------------------------------------------------------------------
# Единицы измерения и валюты
# ---------------------------------------------------------------------------
# (ключи, (род, им.ед., род.ед., род.мн.), (en ед., en мн.))
_UNIT_DEFS = [
    (("ms", "msec", "мс", "мсек"), ("f", "миллисекунда", "миллисекунды", "миллисекунд"), ("millisecond", "milliseconds")),
    (("µs", "μs", "usec", "мкс"), ("f", "микросекунда", "микросекунды", "микросекунд"), ("microsecond", "microseconds")),
    (("ns", "нс"), ("f", "наносекунда", "наносекунды", "наносекунд"), ("nanosecond", "nanoseconds")),
    (("s", "sec", "secs", "сек"), ("f", "секунда", "секунды", "секунд"), ("second", "seconds")),
    (("min", "mins", "мин"), ("f", "минута", "минуты", "минут"), ("minute", "minutes")),
    (("h", "hr", "hrs", "ч"), ("m", "час", "часа", "часов"), ("hour", "hours")),
    (("d", "day", "days", "дн"), ("m", "день", "дня", "дней"), ("day", "days")),
    (("w", "wk", "wks"), ("f", "неделя", "недели", "недель"), ("week", "weeks")),
    (("byte", "bytes", "байт"), ("m", "байт", "байта", "байт"), ("byte", "bytes")),
    (("kb", "кб", "кбайт"), ("m", "килобайт", "килобайта", "килобайт"), ("kilobyte", "kilobytes")),
    (("mb", "мб", "мбайт"), ("m", "мегабайт", "мегабайта", "мегабайт"), ("megabyte", "megabytes")),
    (("gb", "гб", "гбайт"), ("m", "гигабайт", "гигабайта", "гигабайт"), ("gigabyte", "gigabytes")),
    (("tb", "тб", "тбайт"), ("m", "терабайт", "терабайта", "терабайт"), ("terabyte", "terabytes")),
    (("pb", "пб"), ("m", "петабайт", "петабайта", "петабайт"), ("petabyte", "petabytes")),
    (("kib",), ("m", "кибибайт", "кибибайта", "кибибайт"), ("kibibyte", "kibibytes")),
    (("mib",), ("m", "мебибайт", "мебибайта", "мебибайт"), ("mebibyte", "mebibytes")),
    (("gib",), ("m", "гибибайт", "гибибайта", "гибибайт"), ("gibibyte", "gibibytes")),
    (("kbps", "kbit/s"), ("m", "килобит в секунду", "килобита в секунду", "килобит в секунду"), ("kilobit per second", "kilobits per second")),
    (("mbps", "mbit/s"), ("m", "мегабит в секунду", "мегабита в секунду", "мегабит в секунду"), ("megabit per second", "megabits per second")),
    (("gbps", "gbit/s"), ("m", "гигабит в секунду", "гигабита в секунду", "гигабит в секунду"), ("gigabit per second", "gigabits per second")),
    (("hz", "гц"), ("m", "герц", "герца", "герц"), ("hertz", "hertz")),
    (("khz", "кгц"), ("m", "килогерц", "килогерца", "килогерц"), ("kilohertz", "kilohertz")),
    (("mhz", "мгц"), ("m", "мегагерц", "мегагерца", "мегагерц"), ("megahertz", "megahertz")),
    (("ghz", "ггц"), ("m", "гигагерц", "гигагерца", "гигагерц"), ("gigahertz", "gigahertz")),
    (("px", "пкс"), ("m", "пиксель", "пикселя", "пикселей"), ("pixel", "pixels")),
    (("dpi",), ("m", "ди пи ай", "ди пи ай", "ди пи ай"), ("d p i", "d p i")),
    (("fps",), ("m", "кадр в секунду", "кадра в секунду", "кадров в секунду"), ("frame per second", "frames per second")),
    (("rpm",), ("m", "оборот в минуту", "оборота в минуту", "оборотов в минуту"), ("rpm", "rpm")),
    (("db", "дб"), ("m", "децибел", "децибела", "децибел"), ("decibel", "decibels")),
    (("mm", "мм"), ("m", "миллиметр", "миллиметра", "миллиметров"), ("millimeter", "millimeters")),
    (("cm", "см"), ("m", "сантиметр", "сантиметра", "сантиметров"), ("centimeter", "centimeters")),
    (("m", "м"), ("m", "метр", "метра", "метров"), ("meter", "meters")),
    (("km", "км"), ("m", "километр", "километра", "километров"), ("kilometer", "kilometers")),
    (("mg", "мг"), ("m", "миллиграмм", "миллиграмма", "миллиграммов"), ("milligram", "milligrams")),
    (("kg", "кг"), ("m", "килограмм", "килограмма", "килограммов"), ("kilogram", "kilograms")),
    (("lb", "lbs"), ("m", "фунт", "фунта", "фунтов"), ("pound", "pounds")),
    (("ml", "мл"), ("m", "миллилитр", "миллилитра", "миллилитров"), ("milliliter", "milliliters")),
    (("l", "л"), ("m", "литр", "литра", "литров"), ("liter", "liters")),
    (("%", "pct", "percent", "процент"), ("m", "процент", "процента", "процентов"), ("percent", "percent")),
    (("‰",), ("m", "промилле", "промилле", "промилле"), ("per mille", "per mille")),
    (("°", "deg", "degrees"), ("m", "градус", "градуса", "градусов"), ("degree", "degrees")),
    (("°c", "℃"), ("m", "градус цельсия", "градуса цельсия", "градусов цельсия"), ("degree celsius", "degrees celsius")),
    (("°f", "℉"), ("m", "градус фаренгейта", "градуса фаренгейта", "градусов фаренгейта"), ("degree fahrenheit", "degrees fahrenheit")),
    (("x", "×"), ("m", "раз", "раза", "раз"), ("time", "times")),
    (("k", "тыс"), ("f", "тысяча", "тысячи", "тысяч"), ("thousand", "thousand")),
    (("млн", "mln", "mil"), ("m", "миллион", "миллиона", "миллионов"), ("million", "million")),
    (("млрд", "bln", "bn"), ("m", "миллиард", "миллиарда", "миллиардов"), ("billion", "billion")),
]
# величины, прикрепляемые к числу без пробела (5k, 3M, 7B); регистр важен
_MAGS = {
    "k": ("f", "тысяча", "тысячи", "тысяч"), "K": ("f", "тысяча", "тысячи", "тысяч"),
    "M": ("m", "миллион", "миллиона", "миллионов"), "B": ("m", "миллиард", "миллиарда", "миллиардов"),
}
_MAGS_EN = {"k": ("thousand", "thousand"), "K": ("thousand", "thousand"),
            "M": ("million", "million"), "B": ("billion", "billion")}
# валюты: (род, им., род.ед., род.мн.), (en), копейки (род, ...), (en)
_CURRENCIES = {
    "$": (("m", "доллар", "доллара", "долларов"), ("dollar", "dollars"),
          ("m", "цент", "цента", "центов"), ("cent", "cents")),
    "€": (("m", "евро", "евро", "евро"), ("euro", "euros"),
          ("m", "цент", "цента", "центов"), ("cent", "cents")),
    "£": (("m", "фунт", "фунта", "фунтов"), ("pound", "pounds"),
          ("m", "пенни", "пенни", "пенни"), ("penny", "pence")),
    "¥": (("f", "иена", "иены", "иен"), ("yen", "yen"), ("f", "сена", "сены", "сен"), ("sen", "sen")),
    "₽": (("m", "рубль", "рубля", "рублей"), ("ruble", "rubles"),
          ("f", "копейка", "копейки", "копеек"), ("kopeck", "kopecks")),
    "₴": (("f", "гривна", "гривны", "гривен"), ("hryvnia", "hryvnias"),
          ("f", "копейка", "копейки", "копеек"), ("kopeck", "kopecks")),
    "₿": (("m", "биткоин", "биткоина", "биткоинов"), ("bitcoin", "bitcoins"), None, None),
}
_CURRENCY_WORDS = {
    "usd": "$", "dollar": "$", "dollars": "$", "долл": "$", "eur": "€", "euro": "€", "euros": "€",
    "gbp": "£", "rub": "₽", "руб": "₽", "uah": "₴", "грн": "₴", "btc": "₿", "jpy": "¥",
}


def _parse_table(text: str, stress: bool = True) -> dict[str, str]:
    table: dict[str, str] = {}
    for line in text.strip().splitlines():
        if "|" not in line:
            continue
        key, value = line.split("|", 1)
        table[key.strip()] = value.strip().replace("+", ST) if stress else value.strip().replace("+", "")
    return table


_RU_DICT = _parse_table(_RU_DICT_TEXT)
_RU_ACRO = _parse_table(_RU_ACRO_TEXT)
_RU_EXT = _parse_table(_RU_EXT_TEXT)
_EN_RESPELL = _parse_table(_EN_RESPELL_TEXT, stress=False)

_UNITS: dict[str, tuple] = {}
for _keys, _ru, _en in _UNIT_DEFS:
    for _k in _keys:
        _UNITS[_k] = (_ru, _en)
# единицы, которые считаются единицами только вплотную к числу (5s, 3m, 2h), иначе это слова
_UNIT_ATTACHED = {"s", "m", "l", "h", "d", "w", "x", "k", "ns", "ч", "м", "л", "с", "×"}

# ---------------------------------------------------------------------------
# Английские слова -> кириллица по правилам чтения
# ---------------------------------------------------------------------------

_VOWELS = "aeiouy"
_SIMPLE = {
    "b": "б", "d": "д", "f": "ф", "k": "к", "l": "л", "m": "м", "n": "н", "p": "п", "r": "р",
    "t": "т", "v": "в", "z": "з", "h": "х", "q": "к", "j": "дж", "x": "кс", "w": "в", "c": "к",
    "g": "г", "s": "с",
}
_MAGIC_TAILS = ("", "s", "d", "ly", "ment", "ments", "ness")


def _is_cons(ch: str) -> bool:
    return ch.isalpha() and ch not in _VOWELS


def _magic_e(w: str, i: int) -> int | None:
    """Гласная w[i] читается по алфавиту, если дальше ровно одна согласная и немая e
    (make, line, note, use) или согласная + le (table, title). Индекс немой e либо None."""
    n = len(w)
    if i + 2 < n and _is_cons(w[i + 1]) and w[i + 1] != "x":
        if w[i + 2] == "e" and w[i + 3:] in _MAGIC_TAILS:
            return i + 2
        if w[i + 2: i + 4] == "le" and i + 4 == n:
            return -1  # долгая гласная без немой e (e обработает правило -le)
    return None


def _vowel_groups(w: str) -> int:
    return len(re.findall(r"[aeiouy]+", w))


def ru_rules(word: str) -> str:
    """Незнакомое английское слово -> кириллица, как его прочёл бы русскоязычный разработчик."""
    w = re.sub(r"[^a-z]", "", word.lower())
    n = len(w)
    out: list[str] = []
    silent: set[int] = set()
    i = 0
    while i < n:
        if i in silent:
            i += 1
            continue
        c = w[i]
        r = w[i:]
        prev = w[i - 1] if i else ""
        nxt = w[i + 1] if i + 1 < n else ""
        # ---- суффиксы и многобуквенные сочетания
        if r.startswith("ation"):
            out.append("эйшн"); i += 5; continue
        if r.startswith("ator") and i + 4 == n:
            out.append("эйтор"); i += 4; continue
        if r.startswith("ate") and i + 3 == n and i > 0:
            out.append("ейт"); i += 3; continue
        if r.startswith(("izer", "iser")) and i + 4 == n:
            out.append("айзер"); i += 4; continue
        if r in ("ize", "ise") and i > 0:
            out.append("айз"); i += 3; continue
        if r == "ible":
            out.append("ибл"); i += 4; continue
        if r.startswith("ssion"):
            out.append("шн"); i += 5; continue
        if r.startswith("oar"):
            out.append("ор"); i += 3; continue
        if r.startswith("arch"):
            out.append("арк"); i += 4; continue
        if r.startswith("tech"):
            out.append("тек"); i += 4; continue
        if r.startswith("tion"):
            out.append("шн"); i += 4; continue
        if r.startswith("sion"):
            out.append("жн" if prev and prev in _VOWELS else "шн"); i += 4; continue
        if r.startswith("ture") and i + 4 == n:
            out.append("чер"); i += 4; continue
        if r.startswith("ous") and i + 3 == n:
            out.append("ас"); i += 3; continue
        if r in ("ing", "ings"):
            out.append("инг" + ("с" if r == "ings" else "")); i = n; continue
        if r == "ed" and i > 0 and _is_cons(prev):
            last = out[-1][-1] if out else ""
            out.append("ед" if last in "тд" else ("т" if last in "пкфсхцчшщ" else "д")); i = n; continue
        if r == "ed" and i > 0:
            out.append("д"); i = n; continue
        if r == "es" and i > 0 and (prev in "sxz" or (out and out[-1][-1] in "чшж")):
            out.append("из"); i = n; continue
        if r == "le" and i > 0 and _is_cons(prev) and i + 2 == n:
            out.append("л"); i = n; continue
        for pat, rep in (("tch", "ч"), ("dge", "дж"), ("sch", "ск"), ("chr", "кр"), ("igh", "ай")):
            if r.startswith(pat):
                out.append(rep); i += len(pat); break
        else:
            pat = ""
        if pat:
            continue
        if r.startswith("ch"):
            out.append("ч"); i += 2; continue
        if r.startswith("ck"):
            out.append("к"); i += 2; continue
        if r.startswith("dg"):
            out.append("дж"); i += 2; continue
        if r.startswith("ph"):
            out.append("ф"); i += 2; continue
        if r.startswith("sh"):
            out.append("ш"); i += 2; continue
        if r.startswith("th"):
            out.append("т"); i += 2; continue
        if r.startswith("wh"):
            out.append("в"); i += 2; continue
        if i == 0 and r[:2] in ("kn", "gn"):
            out.append("н"); i += 2; continue
        if i == 0 and r.startswith("wr"):
            out.append("р"); i += 2; continue
        if r.startswith("mb") and i + 2 == n:
            out.append("м"); i += 2; continue
        if r.startswith("qu"):
            out.append("кв"); i += 2; continue
        if r.startswith("gh"):
            if i + 2 == n or _char_is(w, i + 2, "t"):
                i += 2
            else:
                out.append("г"); i += 2
            continue
        # ---- согласные
        if c in "bdfklmnprtvzhqjxw":
            if c == nxt and c not in "w":
                i += 1
                continue  # двойная согласная читается как одна
            out.append(_SIMPLE[c]); i += 1; continue
        if c == "c":
            if nxt == "c" and i + 2 < n and w[i + 2] in "eiy":
                out.append("кс"); i += 2; continue
            if nxt == "c":
                out.append("к"); i += 2; continue
            out.append("с" if nxt and nxt in "eiy" else "к"); i += 1; continue
        if c == "g":
            if nxt == "g":
                out.append("г"); i += 2; continue
            if r.startswith("gue") and i + 3 == n:
                out.append("г"); i += 3; continue
            if nxt == "u" and i + 2 < n and w[i + 2] in "aeio":
                out.append("г"); i += 2; continue
            if nxt and nxt in "eiy" and not r.startswith(("get", "gear", "gift", "give", "girl", "geek", "gig")):
                out.append("дж"); i += 1; continue
            out.append("г"); i += 1; continue
        if c == "s":
            if nxt == "s":
                out.append("с"); i += 2; continue
            if r.startswith("sc") and i + 2 < n and w[i + 2] in "eiy":
                out.append("с"); i += 2; continue
            if prev and prev in _VOWELS and nxt and nxt in _VOWELS:
                out.append("з")
            else:
                out.append("с")
            i += 1; continue
        # ---- гласные
        if c == "y":
            if i == 0 and nxt and nxt in _VOWELS:
                out.append("й")
            elif _magic_e(w, i) is not None:
                m = _magic_e(w, i)
                if m and m > 0:
                    silent.add(m)
                out.append("ай")
            elif i + 1 == n:
                out.append("ай" if _vowel_groups(w) == 1 else "и")
            else:
                out.append("и")
            i += 1; continue
        if c in "aeiou":
            m = _magic_e(w, i)
            two = r[:2]
            if two in ("ai", "ay") and c == "a":
                out.append("ей"); i += 2; continue
            if two in ("au", "aw"):
                out.append("о"); i += 2; continue
            if two == "ee":
                out.append("и"); i += 2; continue
            if two == "ea":
                out.append("е" if w[i + 2:i + 3] == "d" or w[i + 2:i + 4] == "th" else "и"); i += 2; continue
            if two == "ei":
                out.append("ей"); i += 2; continue
            if two == "ey":
                out.append("и" if i + 2 == n else "ей"); i += 2; continue
            if two == "ew":
                out.append("ью"); i += 2; continue
            if two == "ie":
                out.append("и"); i += 2; continue
            if two == "oo":
                out.append("у"); i += 2; continue
            if two == "oa":
                out.append("оу"); i += 2; continue
            if two == "ou":
                out.append("ау"); i += 2; continue
            if two == "ow":
                out.append("оу" if i + 2 == n else "ау"); i += 2; continue
            if two in ("oi", "oy"):
                out.append("ой"); i += 2; continue
            if two == "ue" and i + 2 == n:
                out.append("ю"); i += 2; continue
            if two == "ui":
                out.append("и"); i += 2; continue
            if nxt == "r" and c in "iu" and not (i + 2 < n and w[i + 2] in _VOWELS):
                out.append("ёр"); i += 2; continue
            if m is not None:
                if m > 0:
                    silent.add(m)
                out.append({"a": "ей", "e": "и", "i": "ай", "o": "оу", "u": "ю"}[c]); i += 1; continue
            if c == "e" and i + 1 == n and i > 1 and _is_cons(prev):
                i += 1
                continue  # немая e на конце
            if c == "a" and nxt == "r" and not (i + 2 < n and w[i + 2] in _VOWELS):
                out.append("ар"); i += 2; continue
            if c == "u" and nxt and _is_cons(nxt) and nxt not in "rx" and i + 2 < n and w[i + 2] in _VOWELS:
                out.append("ю"); i += 1; continue
            if c == "a":
                out.append("а" if i + 1 == n else "э")
            elif c == "e":
                out.append("э" if i == 0 else "е")
            elif c == "i":
                out.append("и")
            elif c == "o":
                out.append("о")
            else:  # u
                out.append("у" if r[1:3] in ("sh", "ll") or (nxt == "t" and i + 2 == n) else "а")
            i += 1; continue
        i += 1  # неизвестный символ (не должен встречаться)
    return "".join(out)


def _char_is(w: str, idx: int, ch: str) -> bool:
    return idx < len(w) and w[idx] == ch


def _ru_plural(reading: str) -> str:
    if " " in reading or not reading:
        return reading
    last = reading[-1]
    if last in "кгхжчшщ":
        return reading + "и"
    if last in "ьй":
        return reading[:-1] + "и"
    if last == "а":
        return reading[:-1] + "ы"
    if last == "я":
        return reading[:-1] + "и"
    if last in "аеёиоуыэюя":
        return reading
    return reading + "ы"


def _ru_ed(reading: str) -> str:
    last = reading[-1]
    if last in "тд":
        return reading + "ед"
    if last in "пкфсхцчшщ":
        return reading + "т"
    return reading + "д"


def ru_english_word(w: str) -> str:
    """Латинское слово (нижний регистр, без апострофов) -> кириллица: словарь, формы, правила."""
    if w in _RU_DICT:
        return _RU_DICT[w]
    if w in _RU_ACRO:
        return _RU_ACRO[w]
    if len(w) > 3 and w.endswith("ies") and w[:-3] + "y" in _RU_DICT:
        return _ru_plural(_RU_DICT[w[:-3] + "y"])
    if len(w) > 2 and w.endswith("es") and w[:-2] in _RU_DICT:
        return _ru_plural(_RU_DICT[w[:-2]])
    if len(w) > 2 and w.endswith("s") and w[:-1] in _RU_DICT:
        return _ru_plural(_RU_DICT[w[:-1]])
    if len(w) > 4 and w.endswith("ing"):
        base = w[:-3]
        for cand in (base, base + "e", base[:-1] if len(base) > 1 and base[-1] == base[-2] else ""):
            if cand and cand in _RU_DICT and " " not in _RU_DICT[cand]:
                return _RU_DICT[cand] + "инг"
    if len(w) > 3 and w.endswith("ed"):
        base = w[:-2]
        for cand in (base, base + "e", w[:-1], base[:-1] if len(base) > 1 and base[-1] == base[-2] else ""):
            if cand and cand in _RU_DICT and " " not in _RU_DICT[cand]:
                return _ru_ed(_RU_DICT[cand])
    return ru_rules(w)


# Кириллица -> латиница (для английской озвучки)
_TRANSLIT = {
    "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "yo", "ж": "zh", "з": "z",
    "и": "i", "й": "y", "к": "k", "л": "l", "м": "m", "н": "n", "о": "o", "п": "p", "р": "r",
    "с": "s", "т": "t", "у": "u", "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh",
    "щ": "shch", "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
}
_UK_TRANSLIT = {"є": "ye", "і": "i", "ї": "yi", "ґ": "g"}


def translit(word: str) -> str:
    return "".join(_TRANSLIT.get(c, _UK_TRANSLIT.get(c, c)) for c in word.lower())


_GREEK = {
    "α": ("альфа", "alpha"), "β": ("бета", "beta"), "γ": ("гамма", "gamma"), "δ": ("дельта", "delta"),
    "ε": ("эпсилон", "epsilon"), "θ": ("тета", "theta"), "λ": ("лямбда", "lambda"),
    "μ": ("мю", "mu"), "π": ("пи", "pi"), "σ": ("сигма", "sigma"), "τ": ("тау", "tau"),
    "φ": ("фи", "phi"), "ω": ("омега", "omega"), "Δ": ("дельта", "delta"), "Σ": ("сигма", "sigma"),
    "Ω": ("омега", "omega"), "Π": ("пи", "pi"), "Λ": ("лямбда", "lambda"),
}

# Символы -> слова (ru, en).
_SYMBOLS = {
    "&": ("и", "and"), "&&": ("и", "and"), "||": ("или", "or"), "+": ("плюс", "plus"),
    "=": ("равно", "equals"), "==": ("равно", "equals"), "===": ("равно", "equals"),
    "!=": ("не равно", "is not equal to"), "≠": ("не равно", "is not equal to"),
    "<=": ("меньше или равно", "is at most"), "≤": ("меньше или равно", "is at most"),
    ">=": ("больше или равно", "is at least"), "≥": ("больше или равно", "is at least"),
    "->": ("в", "to"), "→": ("в", "to"), "=>": ("в", "to"), "⇒": ("в", "to"), "➜": ("в", "to"),
    "←": ("из", "from"), "<-": ("из", "from"), "⇐": ("из", "from"), "↔": ("и обратно", "and back"),
    "↑": ("вверх", "up"), "↓": ("вниз", "down"),
    "×": ("умножить на", "times"), "÷": ("разделить на", "divided by"), "±": ("плюс-минус", "plus or minus"),
    "≈": ("примерно", "about"), "∞": ("бесконечность", "infinity"), "√": ("корень из", "square root of"),
    "∑": ("сумма", "sum"), "©": ("копирайт", "copyright"), "§": ("параграф", "section"),
    "№": ("номер", "number"), "€": ("евро", "euros"), "£": ("фунтов", "pounds"), "¥": ("иен", "yen"),
    "₽": ("рублей", "rubles"), "₴": ("гривен", "hryvnias"), "₿": ("биткоинов", "bitcoins"),
    "%": ("процент", "percent"), "‰": ("промилле", "per mille"), "°": ("градусов", "degrees"),
    "½": ("одна вторая", "one half"), "¼": ("одна четвёртая", "one quarter"),
    "¾": ("три четвёртых", "three quarters"), "⅓": ("одна треть", "one third"),
    "⅔": ("две трети", "two thirds"), "^": ("в степени", "to the power of"),
    "\\": ("", ""),
}


# ---------------------------------------------------------------------------
# Фразы-обвязка (ru, en)
# ---------------------------------------------------------------------------

_PH = {
    "minus": ("минус", "minus"), "point": ("точка", "point"), "dot": ("точка", "dot"),
    "at": ("собака", "at"), "slash": ("слэш", "slash"), "link": ("ссылка на", "link to"),
    "id_end": ("идентификатор, окончание", "id ending in"), "id": ("идентификатор", "id"),
    "commit": ("коммит", "commit"), "hash": ("хеш", "hash"),
    "from": ("от", "from"), "to": ("до", "to"), "approx": ("примерно", "about"),
    "plus": ("плюс", "plus"), "by": ("на", "by"), "of": ("из", "of"), "hex": ("хекс", "hex"),
    "long_id": ("длинный идентификатор", "long identifier"),
    "long_hex": ("длинное шестнадцатеричное число", "long hex number"),
    "number": ("номер", "number"), "hid": ("точка", "dot"),
}
_MONTHS_RU = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа",
              "сентября", "октября", "ноября", "декабря"]
_MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August",
              "September", "October", "November", "December"]
_GEN_PREV = {"до", "от", "около", "более", "менее", "больше", "меньше", "свыше", "из", "без",
             "для", "после", "кроме", "среди", "вместо", "ниже", "выше", "возле", "против",
             "начиная", "у", "из-за"}
_PREP_PREV = {"в", "на", "о", "об", "при", "обо"}
_RANGE_PREPS = {"в", "на", "за", "через", "по", "с", "около", "к", "от", "до", "из", "для", "при",
                "под", "над", "у", "о", "об", "про", "между", "среди", "без", "после", "до",
                "ровно", "примерно", "более", "менее", "свыше"}
_FEM_STEMS = ("секунд", "минут", "недел", "строк", "ошибк", "задач", "страниц", "запис", "штук",
              "копейк", "команд", "функци", "папк", "ветк", "таблиц", "картинк", "сесси", "сторон",
              "версий", "версии", "фотограф", "кнопк", "роль", "ролей", "роли", "ссылк", "иконк",
              "тысяч", "сотн", "дюжин", "порц", "миссий", "миссия", "вкладк", "очеред", "метк",
              "оценк", "правк", "нейронк", "модел", "реплик", "лини", "глав", "част")
_NEUT_STEMS = ("сообщени", "мест", "окн", "слов", "поле", "поля", "полей", "событи", "устройств",
               "приложени", "изменени", "действи", "задани", "правил", "чисел", "число", "значени",
               "решени", "обновлени", "уведомлени", "расширени", "подключени", "отделени",
               "упоминани", "голосовани", "яблок", "ведр", "очк", "зеркал")

_RU_ABBR = {"сша": "сэ шэ а", "ии": "и и", "ес": "е эс", "оос": "о о эс", "ооо": "о о о",
            "нато": "нато", "ип": "и пэ"}


def ru_noun_gender(word: str) -> str:
    w = word.lower()
    if w.startswith(("тысяч", "тыс")) and not w.startswith("тысячелет"):
        return "f"
    if any(w.startswith(s) for s in _FEM_STEMS):
        return "f"
    if any(w.startswith(s) for s in _NEUT_STEMS):
        return "n"
    return "m"


# ---------------------------------------------------------------------------
# Регулярные выражения стадий
# ---------------------------------------------------------------------------

_CUR = "$€£¥₽₴₿"
_URL_RE = re.compile(r"(?:https?|ftp|wss?)://[^\s<>\"'`()\[\]]+|(?<![\w/@.])www\.[^\s<>\"'`()\[\]]+", re.I)
_EMAIL_RE = re.compile(r"(?<![\w.+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
_PATH_RE = re.compile(
    r"(?<![\w/.:~@-])(?:(?:~|\.{1,2})?(?:/[\w.@+~-]+)+/?|[\w@+~-][\w.@+~-]*(?:/[\w.@+~-]+)+/?)(?![\w@])"
)
_UUID_RE = re.compile(r"(?<![\w-])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![\w-])")
_HEXLIT_RE = re.compile(r"(?<![\w.])0[xX]([0-9a-fA-F]{1,40})(?![\w])")
_HASH_RE = re.compile(r"(?<![\w.-])(?=[0-9a-fA-F]*\d)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{7,64}(?![\w-])")
_BIGID_RE = re.compile(r"(?<![\w.])\d{13,}(?![\w.])")
_ISO_RE = re.compile(
    r"(?<![\w.-])(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s?(Z|[+-]\d{2}:?\d{2})?)?(?![\w-])"
)
_DMY_RE = re.compile(r"(?<![\w.])(\d{1,2})\.(\d{1,2})\.(\d{4})(?![\w]|\.\d)")
_SLASHDATE_RE = re.compile(r"(?<![\w./])(\d{1,2})/(\d{1,2})/(\d{4})(?![\w/])")
_YEAR_RE = re.compile(r"(?<![\w.])(\d{4})\s?(?:(гг?)\.|(года|году|год)(?![а-яё]))")
_TIME_RE = re.compile(
    r"(?<![\w:.])(\d{1,2}):([0-5]\d)(?::([0-5]\d))?(?![\d:])(?:\s?([AaPp]\.?[Mm]\.?)(?![A-Za-z]))?"
)
_RATIO_RE = re.compile(r"(?<![\w.:/])(\d{1,3}):(\d{1,3})(?![\w:])")
_RANGE_RE = re.compile(
    r"(?:(?<!\w)[сС]\s+)?(?<![\w.,/:$€£-])([$€£]?)(\d{1,2}:\d{2}|\d+(?:\.\d+)?)\s?[-–—]\s?([$€£]?)(\d{1,2}:\d{2}|\d+(?:\.\d+)?)(?!\d|\.\d|:\d)"
)
_VER_RE = re.compile(r"(?<![\w.])([vV])?(\d+(?:\.\d+){2,})(?![\w]|\.\d)")
_VER1_RE = re.compile(r"(?<![\w.])[vV](\d+(?:\.\d+)?)(?![\w]|\.\d)")
_DIM_RE = re.compile(r"(?<![\w.])(\d+(?:\.\d+)?)\s?[x×]\s?(\d+(?:\.\d+)?)(?![\w.]?\w)")
_FRACT_RE = re.compile(r"(?<![\w.:/])(\d{1,6})/(\d{1,6})(?![\w/:]|\.\d)")
_ORU = r"(?:ыми|ими|ого|ому|его|ая|ое|ой|ей|ым|ом|им|ых|их|ую|ые|ие|ий|ый|го|му|ю|й|я|е|м|х)"


def _num_re(decimal_comma: bool) -> re.Pattern:
    frac = r"(?:\.(?P<frac>\d+)" + (r"|,(?P<cfrac>\d{1,2})(?!\d|,\d)" if decimal_comma else "") + r")?"
    return re.compile(
        r"(?P<neg>(?<![\w.)\]-])[-−](?=[" + _CUR + r"]?\d))?"
        r"(?<![\w.])(?<!\d,)"
        r"(?P<cur>[" + _CUR + r"])?"
        r"(?P<int>\d{1,3}(?:[,_\u00a0\u202f]\d{3})+(?!\d)|\d{1,3}(?: \d{3}){2,}(?!\d)|\d+)" + frac +
        r"(?:(?P<mag>[kKMB])(?![A-Za-z0-9])"
        r"|(?P<oen>st|nd|rd|th)(?![A-Za-z])"
        r"|-(?P<oru>" + _ORU + r")(?![а-яёА-ЯЁA-Za-z])"
        r"|-(?P<cword>[а-яё]{3,})"
        r"|(?P<sp>[ \u00a0]?)(?P<unit>%|‰|°\s?[CcFf]?|℃|℉|[A-Za-zµμ×]+(?:/[A-Za-z]+)?|[а-яё]+)"
        r"(?![A-Za-zА-Яа-яЁё0-9])(?P<udot>\.(?=\s*[a-zа-яё0-9]|,))?"
        r")?"
    )


_NUM_RE = {True: _num_re(True), False: _num_re(False)}
_WORD_RE = re.compile(
    r"(?P<lat>(?:(?<![\w.])\.)?_*[A-Za-z0-9]+(?:['’][A-Za-z]+)?(?:[._\-/]+[A-Za-z0-9]+(?:['’][A-Za-z]+)?)*)"
    r"(?P<sfx>['’][а-яё]+)?"
    r"|(?P<cyr>[А-Яа-яЁёІіЇїЄєҐґ]+(?:-[А-Яа-яЁёІіЇїЄєҐґ]+)*)"
)
_SYM_RE = re.compile(
    r"&&|\|\||===|==|!=|<=|>=|=>|->|<-|[&+=<>→←⇒⇐↔↑↓➜×÷±≈≠≤≥∞√∑©§№€£¥₽₴₿%‰°½¼¾⅓⅔^@#$~|*/\\"
    r"αβγδεθλμπστφωΔΣΩΠΛ()\[\]{}]"
)
_EMOJI_RE = re.compile(
    "[\U0001F000-\U0001FAFF\u2300-\u23FF\u2500-\u27BF\u2B00-\u2BFF\uFE00-\uFE0F\u200B-\u200F"
    "\u2028-\u202E\u2060-\u206F\u20E3\U000E0000-\U000E007F\u00AD\uFEFF\u2022\u00B7\u2219\u25CF]"
)
_LATIN_FOLD = {"ß": "ss", "æ": "ae", "Æ": "AE", "œ": "oe", "Œ": "OE", "ø": "o", "Ø": "O", "đ": "d",
               "Đ": "D", "ł": "l", "Ł": "L", "ı": "i", "þ": "th"}


def _pronounceable(low: str) -> bool:
    return _vowel_groups(low) >= 2 and not re.search(r"[^aeiouy]{3}", low)


def _normalize(text: str) -> str:
    """Общая чистка: эмодзи, markdown, типографика, служебная разметка Discord."""
    t = unicodedata.normalize("NFC", str(text)).replace(ST, "").replace("\r\n", "\n").replace("\r", "\n")
    t = re.sub(r"[➜➡⮕]", " -> ", t)
    t = re.sub(r"<a?:\w+:\d+>|<[@#][!&]?\d+>|<t:\d+(?::\w)?>", " ", t)  # эмодзи/упоминания Discord
    t = _EMOJI_RE.sub(" ", t)
    t = re.sub(r"(?<![\w:]):[a-z0-9_+-]{2,}:(?![\w:])", " ", t)  # :shortcode:
    out = []
    for ch in t:
        o = ord(ch)
        if (0xFF01 <= o <= 0xFF5E or 0x2070 <= o <= 0x209F or 0x2460 <= o <= 0x24FF
                or 0xFB00 <= o <= 0xFB06 or 0x1D400 <= o <= 0x1D7FF or ch in "²³¹\u00a0\u202f\u2009\u2007\u2002\u2003"):
            ch = unicodedata.normalize("NFKC", ch)
            ch = ch.replace("\u202f", " ")
        elif ch in _LATIN_FOLD:
            ch = _LATIN_FOLD[ch]
        elif 0x00C0 <= o <= 0x024F:
            ch = "".join(c for c in unicodedata.normalize("NFD", ch) if not unicodedata.combining(c))
        out.append(ch)
    t = "".join(out)
    t = t.replace("™", "").replace("®", "")
    t = re.sub(r"[“”„«»‹›\"`]", "", t)
    t = t.replace("‘", "'").replace("’", "'").replace("′", "'").replace("″", "")
    t = re.sub(r"\s*[—―]\s*", " – ", t)
    t = t.replace("‑", "-").replace("‒", "-")
    t = re.sub(r"\.{3,}|…", "…", t)
    t = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"\[([^\]]+)\]\((?:[^)\s]+)\)", r"\1", t)
    t = re.sub(r"\*\*|__|~~", "", t)
    t = re.sub(r"(?<![\w*])\*(?=\S)|(?<=\S)\*(?![\w*])", "", t)
    t = re.sub(r"(?<![\w])_+(?=\w)|(?<=\w)_+(?![\w])", "", t)
    # построчно: списки, заголовки, цитаты, таблицы -> предложения
    sentences: list[str] = []
    prev_marked = False
    for raw in t.split("\n"):
        line = raw.strip()
        if not line or re.fullmatch(r"[-*_=\s|:]{3,}", line):
            if sentences and not re.search(r"[.!?…:;,]$", sentences[-1]) and not line:
                sentences[-1] += "."
            continue
        stripped = re.sub(r"^(?:#{1,6}\s+|>+\s*|(?:[-*+]|\d{1,3}[.)])\s+)", "", line)
        marked = stripped != line or "|" in line  # пункт списка, заголовок, цитата, строка таблицы
        line = stripped
        if "|" in line:
            line = ", ".join(c.strip() for c in line.strip("|").split("|") if c.strip())
        if sentences and not re.search(r"[.!?…:;,]$", sentences[-1]):
            # строка без маркера и с маленькой буквы - продолжение того же предложения (перенос абзаца)
            if marked or prev_marked or not re.match(r"[a-zа-яё]", line):
                sentences[-1] += "."
        sentences.append(line)
        prev_marked = marked
    return " ".join(sentences)


# ---------------------------------------------------------------------------
# Основной читатель
# ---------------------------------------------------------------------------


class _Speaker:
    def __init__(self, lang: str):
        self.lang = lang
        self.ru = lang == "ru"
        self._i = 0 if self.ru else 1

    # ---- мелкие помощники ------------------------------------------------
    def ph(self, key: str) -> str:
        return _PH[key][self._i]

    def letter(self, ch: str) -> str:
        return (_RU_LETTERS if self.ru else _EN_LETTERS).get(ch, ch)

    def spell(self, word: str) -> str:
        out = []
        for ch in word.lower():
            if ch.isdigit():
                out.append(self.digits(ch))
            elif ch.isalpha():
                out.append(self.letter(ch))
        return " ".join(out)

    def digits(self, s: str) -> str:
        return ru_digits(s) if self.ru else en_digits(s)

    def card(self, n: int, gender: str = "m", gen: bool = False) -> str:
        return ru_cardinal(n, gender, gen) if self.ru else en_cardinal(n)

    def num_token(self, s: str) -> str:
        if len(s) > 1 and s[0] == "0":
            return self.digits(s)
        return self.card(int(s))

    def frac_words(self, frac: str) -> str:
        if self.ru and not frac.startswith("0") and len(frac) <= 3:
            return ru_cardinal(int(frac))
        return self.digits(frac)

    def _prev_word(self, s: str, pos: int) -> str:
        m = re.search(r"([А-Яа-яЁё]+)[  ]*$", s[max(0, pos - 40):pos])
        return m.group(1).lower() if m else ""

    def noun(self, forms: tuple, n: int, frac: bool, gen: bool) -> str:
        """Существительное-единица после числа: forms = ru (род, им, род.ед, род.мн) или en (ед, мн)."""
        if self.ru:
            return forms[1 + ru_count_form(n, gen, frac)]
        return forms[0] if n == 1 and not frac else forms[1]

    def quantity(self, n: int, frac: str | None, forms: tuple | None, gen: bool,
                 gender: str = "m", acc_f: bool = False) -> str:
        """«число + единица» с согласованием: 2 секунды -> две секунды."""
        g = forms[0] if (forms and self.ru) else gender
        if frac is not None:
            text = self.card(n, "m", gen) + " " + self.ph("point") + " " + self.frac_words(frac)
        else:
            text = self.card(n, g, gen)
            if self.ru and acc_f and g == "f" and text.endswith("одна"):
                text = text[:-4] + "одну"
        if forms is not None:
            text += " " + self.noun(forms, n, frac is not None, gen)
        return text

    # ---- слова и составные токены ----------------------------------------
    def _hit(self, p: str) -> str | None:
        low = p.lower().replace("'", "").replace("’", "")
        if self.ru:
            if p.isupper() and len(p) > 1:
                return _RU_ACRO.get(low) or _RU_DICT.get(low)
            return _RU_DICT.get(low) or _RU_ACRO.get(low)
        return _EN_RESPELL.get(low)

    def lower_word(self, low: str) -> str:
        low = low.replace("’", "'")
        if not re.search(r"[aeiouy]", low) and len(low) >= 2:
            return self.spell(low)
        if self.ru:
            return ru_english_word(low.replace("'", ""))
        return low

    def piece(self, x: str) -> str:
        if x.isdigit():
            return self.num_token(x)
        if len(x) == 1 and x.isupper() and x != "I":
            return self.letter(x.lower())
        hit = self._hit(x)
        if hit is not None:
            return hit
        low = x.lower()
        if x.isupper():
            if len(x) <= 3 or (len(x) <= 5 and not _pronounceable(low)):
                return self.spell(low)
            return self.lower_word(low)
        if len(low) == 1:
            return low if (not self.ru and low in "ai") else self.letter(low)
        return self.lower_word(low)

    def _opaque(self, tok: str) -> bool:
        digits = sum(c.isdigit() for c in tok)
        letters = sum(c.isalpha() for c in tok)
        if len(tok) >= 16 and digits and letters and not re.search(r"[._\-/]", tok):
            return True
        if len(tok) >= 24 and digits >= 4 and letters >= 4:
            return True
        if len(tok) >= 28 and letters == len(tok):
            return True
        # случайная строка из «ключа»: длинный токен с хаотичной сменой регистра
        return len(tok) >= 20 and len(re.findall(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+", tok)) >= 9

    def word(self, p: str) -> str:
        if not p:
            return ""
        if p.isdigit():
            return self.num_token(p)
        hit = self._hit(p)
        if hit is not None:
            return hit
        if self._opaque(p):
            return self.ph("long_id")
        if "'" in p or "’" in p:
            return self.piece(p)
        pieces = re.findall(r"[A-Z]{2,}(?![a-z])|[A-Z]?[a-z]+|[A-Z]|\d+", p)
        if len(pieces) <= 1:
            return self.piece(p)
        return " ".join(self.piece(x) for x in pieces)

    def _ext(self, ext: str) -> str:
        low = ext.lower()
        if self.ru:
            return _RU_EXT.get(low) or self.word(ext)
        simple = {"json": "jason", "py": "pie", "yml": "yammel", "yaml": "yammel", "env": "env",
                  "log": "log", "zip": "zip", "gif": "gif", "go": "go", "com": "com", "org": "org",
                  "net": "net", "dev": "dev", "app": "app", "lock": "lock", "bin": "bin",
                  "java": "java", "swift": "swift", "toml": "tom el", "jpg": "jay peg",
                  "jpeg": "jay peg"}
        if low in simple:
            return simple[low]
        if len(low) <= 4 and not _pronounceable(low):
            return self.spell(low)
        return self.word(ext)

    def compound(self, tok: str) -> str:
        """Идентификатор, имя файла, домен: hub.ts -> «хаб точка тэ эс», snake_case, kebab-case."""
        tok = tok.strip("_.-/")
        if not tok:
            return ""
        whole = tok.lower().replace("'", "").replace("’", "")
        hit = _RU_DICT.get(whole) if self.ru else _EN_RESPELL.get(whole)
        if hit is not None:
            return hit
        if self._opaque(tok):
            return self.ph("long_id")
        parts = re.split(r"([._\-/]+)", tok)
        if len(tok) >= 30 and any(self._opaque(x) for x in parts[::2]):
            return self.ph("long_id")  # секрет вида sk-ant-...: целиком «длинный идентификатор»
        words: list[str] = []
        for idx, part in enumerate(parts):
            if not part:
                continue
            if idx % 2 == 1:
                if "/" in part:
                    left, right = parts[idx - 1], parts[idx + 1] if idx + 1 < len(parts) else ""
                    short_caps = left.isupper() and right.isupper() and len(left) <= 4 and len(right) <= 4
                    if not short_caps and not (left.lower() == "and" and right.lower() == "or"):
                        words.append(self.ph("slash"))
                if "." in part:
                    words.append(self.ph("dot"))
                continue
            if idx == len(parts) - 1 and idx >= 2 and "." in parts[idx - 1] and part.isalnum():
                words.append(self._ext(part))
            else:
                words.append(self.word(part))
        return " ".join(w for w in words if w)

    def cyr_word(self, w: str) -> str:
        if not self.ru:
            return translit(w)
        low = w.lower()
        if w.isupper() and len(w) >= 2:
            if low in _RU_ABBR:
                return _RU_ABBR[low]
            if not re.search(r"[аеёиоуыэюя]", low):
                return " ".join(_RU_CYR_LETTERS.get(c, c) for c in low)
        return low

    # ---- даты и время ----------------------------------------------------
    def _en_year(self, y: int) -> str:
        if 2000 <= y <= 2009 or y < 1100 or y > 2099:
            return en_cardinal(y)
        hi, lo = divmod(y, 100)
        if lo == 0:
            return en_cardinal(hi) + " hundred"
        return en_cardinal(hi) + " " + (("oh " + en_cardinal(lo)) if lo < 10 else en_cardinal(lo))

    def date_words(self, y: int, mo: int, d: int) -> str:
        if self.ru:
            return f"{ru_ordinal(d, 'n_nom')} {_MONTHS_RU[mo - 1]} {ru_ordinal(y, 'm_gen')} года"
        return f"{_MONTHS_EN[mo - 1]} {en_ordinal(d)}, {self._en_year(y)}"

    def time_words(self, h: int, mi: int, ss: int | None, ap: str | None, gen: bool = False) -> str:
        parts: list[str] = []
        if self.ru:
            if mi == 0 and not ss:
                parts.append(self.card(h, "m", gen) + " " + _UNITS["h"][0][1 + ru_count_form(h, gen)])
            else:
                parts.append(self.card(h, "m", gen))
                parts.append(("ноль " if mi < 10 else "") + ru_cardinal(mi, "m", gen) if mi else "ноль ноль")
                if ss:
                    parts.append(("ноль " if ss < 10 else "") + ru_cardinal(ss, "m", gen))
        else:
            parts.append(en_cardinal(h))
            if mi == 0 and not ss:
                if not ap:
                    parts.append("o'clock")
            else:
                parts.append(("oh " if mi < 10 and mi else "") + en_cardinal(mi) if mi else "oh oh")
                if ss:
                    parts.append(("oh " if ss < 10 else "") + en_cardinal(ss))
        if ap:
            parts.append(self.spell(ap.replace(".", "").lower()))
        return " ".join(parts)

    # ---- стадии -----------------------------------------------------------
    def _url(self, m: re.Match) -> str:
        url, trail = m.group(0), ""
        while url and url[-1] in ".,;:!?":
            trail = url[-1] + trail
            url = url[:-1]
        host = re.sub(r"^(?:[a-z]+://)?(?:www\.)?", "", url, flags=re.I)
        host = re.split(r"[/?#]", host)[0].split("@")[-1].split(":")[0]
        return " " + self.ph("link") + " " + self.compound(host) + " " + trail

    def _email(self, m: re.Match) -> str:
        local, domain = m.group(0).split("@", 1)
        return (" " + self.compound(local.split("+")[0]) + " " + self.ph("at") + " "
                + self.compound(domain) + " ")

    def _path(self, m: re.Match) -> str:
        p = m.group(0)
        segs = [s for s in p.split("/") if s and s not in ("~", ".", "..")]
        if not segs:
            return p
        last = segs[-1]
        if re.fullmatch(r"[\d.]+", last) or not re.search(r"[A-Za-z]", last):
            return p
        has_ext = re.search(r"[A-Za-z0-9_-]\.[A-Za-z0-9]{1,8}$", last) is not None
        leading = p.startswith(("/", "~", "./", "../"))
        if leading and len(segs) == 1 and p.count("/") == 1 and not has_ext and not p.startswith(("~", ".")):
            return " " + self.ph("slash") + " " + self.compound(last) + " "
        if not (leading or p.count("/") >= 2 or has_ext):
            return p
        text = self.compound(last.lstrip("."))
        if last.startswith("."):
            text = self.ph("hid") + " " + text
        return " " + text + " "

    def _tail(self, s: str, n: int = 4) -> str:
        return self.spell(s[:n])

    def _after_id_word(self, m: re.Match) -> bool:
        pre = re.search(r"([A-Za-zА-Яа-яЁё]+)\W*$", m.string[max(0, m.start() - 20):m.start()])
        return bool(pre and pre.group(1).lower() in ("id", "uuid", "guid", "айди", "идентификатор"))

    def _uuid(self, m: re.Match) -> str:
        word = "" if self._after_id_word(m) else self.ph("id")
        return " " + word + " " + self._tail(m.group(0)) + " "

    def _hexlit(self, m: re.Match) -> str:
        h = m.group(1)
        if len(h) > 6:
            return " " + self.ph("long_hex") + " "
        return " " + self.ph("hex") + " " + self.spell(h) + " "

    def _hash(self, m: re.Match) -> str:
        h = m.group(0)
        word = self.ph("commit" if len(h) <= 40 else "hash")
        pre = re.search(r"([A-Za-zА-Яа-яЁё]+)\W*$", m.string[max(0, m.start() - 20):m.start()])
        if pre and pre.group(1).lower() in ("коммит", "коммита", "commit", "хеш", "хэш", "hash", "sha"):
            word = ""
        return " " + word + " " + self._tail(h) + " "

    def _bigid(self, m: re.Match) -> str:
        phrase = self.ph("id_end")
        if self._after_id_word(m):
            phrase = phrase.split(" ", 1)[1] if self.ru else "ending in"
            phrase = phrase.lstrip(", ")
        return " " + phrase + " " + self.digits(m.group(0)[-4:]) + " "

    def _iso(self, m: re.Match) -> str:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if not (1 <= mo <= 12 and 1 <= d <= 31):
            return m.group(0)
        text = self.date_words(y, mo, d)
        if m.group(4) is not None:
            text += " " + self.time_words(int(m.group(4)), int(m.group(5)), int(m.group(6)) if m.group(6) else None, None)
        return " " + text + " "

    def _dmy(self, m: re.Match) -> str:
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if not (1 <= mo <= 12 and 1 <= d <= 31):
            return m.group(0)
        return " " + self.date_words(y, mo, d) + " "

    def _slashdate(self, m: re.Match) -> str:
        a, b, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        d, mo = (a, b) if (self.ru or a > 12) else (b, a)
        if not (1 <= mo <= 12 and 1 <= d <= 31):
            return m.group(0)
        return " " + self.date_words(y, mo, d) + " "

    def _year(self, m: re.Match) -> str:
        y = int(m.group(1))
        pre = self._prev_word(m.string, m.start())
        if not self.ru:
            return " " + self._en_year(y) + " "
        word = m.group(3) or "год"
        if m.group(2) or word == "год":
            form, noun = ("m_prep", "году") if pre in _PREP_PREV else (("m_gen", "года") if pre in _GEN_PREV else ("m_nom", "год"))
        elif word == "году":
            form, noun = "m_prep", "году"
        elif word == "года":
            form, noun = "m_gen", "года"
        else:
            form, noun = "m_nom", "год"
        return " " + ru_ordinal(y, form) + " " + noun + " "

    def _time(self, m: re.Match) -> str:
        h, mi = int(m.group(1)), int(m.group(2))
        ss = int(m.group(3)) if m.group(3) else None
        gen = self.ru and self._prev_word(m.string, m.start()) in _GEN_PREV
        return " " + self.time_words(h, mi, ss, m.group(4), gen) + " "

    def _ratio(self, m: re.Match) -> str:
        return f"{m.group(1)} {self.ph('by')} {m.group(2)}"

    def _range(self, m: re.Match) -> str:
        c1, a, c2, b = m.group(1), m.group(2), m.group(3), m.group(4)
        try:
            if ":" in a:
                ok = tuple(map(int, a.split(":"))) < tuple(map(int, b.split(":"))) if ":" in b else False
            else:
                ok = float(a) < float(b)
        except ValueError:
            ok = False
        if not ok:
            return m.group(0)
        c2 = c2 or c1
        if self.ru:
            pre = self._prev_word(m.string, m.start())
            if m.group(0)[0] in "сС" and ":" in a:
                return f"{self.ph('from')} {a} {self.ph('to')} {b}"
            if pre in _RANGE_PREPS:
                return f"{c1}{a} – {c2}{b}"
            return f"{self.ph('from')} {c1}{a} {self.ph('to')} {c2}{b}"
        return f"{c1}{a} to {c2}{b}"

    def _ver(self, m: re.Match) -> str:
        segs = m.group(2).split(".")
        words = [self.num_token(s) for s in segs]
        text = (" " + self.ph("point") + " ").join(words)
        if m.group(1):
            text = self.letter("v") + " " + text
        return " " + text + " "

    def _ver1(self, m: re.Match) -> str:
        segs = m.group(1).split(".")
        text = (" " + self.ph("point") + " ").join(self.num_token(s) for s in segs)
        return " " + self.letter("v") + " " + text + " "

    def _dim(self, m: re.Match) -> str:
        return f"{m.group(1)} {self.ph('by')} {m.group(2)}"

    def _fract(self, m: re.Match) -> str:
        a, b = m.group(1), m.group(2)
        if (a, b) == ("24", "7"):
            return "24 " + self.ph("by") + " 7" if self.ru else "24 7"
        return f"{a} {self.ph('of')} {b}"

    def _num(self, m: re.Match) -> str:
        g = m.groupdict()
        neg, cur, ints = bool(g["neg"]), g["cur"], g["int"]
        frac = g.get("frac") or g.get("cfrac")
        mag, oen, oru, cword = g["mag"], g["oen"], g["oru"], g["cword"]
        unit, sp, udot = g["unit"], g["sp"] or "", g["udot"] or ""
        digits = re.sub(r"[,_   ]", "", ints)
        n = int(digits)
        pre = self._prev_word(m.string, m.start())
        gen = self.ru and pre in _GEN_PREV
        minus = (self.ph("minus") + " ") if neg else ""

        if len(digits) > 1 and digits[0] == "0" and not frac and not mag and not cur:
            body = self.digits(digits)
            tail = (sp or " ") + unit + udot if unit else ""
            return minus + body + (" " + tail.strip() if tail else "")

        if oen or oru:
            if not self.ru:
                return minus + en_ordinal(n)
            if oen:
                return minus + ru_ordinal(n, "m_nom")
            if oru == "х" and n in (2, 3, 4):
                return minus + ru_cardinal(n, "m", True)
            form = _ORD_SUFFIX_FORMS.get(oru, "m_nom")
            if oru == "ой":
                form = "m_nom" if ru_ordinal(n, "m_nom").endswith("ой") else "f_gen"
            elif oru == "м":
                form = "m_prep" if pre in _PREP_PREV else "m_ins"
            return minus + ru_ordinal(n, form)
        if cword:
            if not self.ru:
                return minus + self.card(n) + " " + translit(cword)
            special = {1: "одно", 90: "девяносто", 100: "сто", 1000: "тысяче"}
            stem = special.get(n) or ru_cardinal(n, "m", True).replace(" ", "")
            return minus + stem + cword

        forms = None
        extra = ""
        gender = "m"
        acc_f = False
        cu = None
        if cur:
            cu = _CURRENCIES[cur]
        if unit:
            unit = re.sub(r"\s", "", unit)
            key = unit if unit in _UNITS else unit.lower()
            if key in _UNITS and not (key in _UNIT_ATTACHED and sp):
                forms = _UNITS[key][0 if self.ru else 1]
            elif key in _CURRENCY_WORDS and not cur:
                cu = _CURRENCIES[_CURRENCY_WORDS[key]]
            else:
                extra = (sp or " ") + unit + udot
                if self.ru and re.fullmatch(r"[а-яё]+", unit):
                    gender = ru_noun_gender(unit)
                    acc_f = gender == "f" and unit.endswith(("у", "ю"))
        if cu is not None:
            cforms = cu[0] if self.ru else cu[1]
            if mag:
                text = self._with_mag(n, frac, mag, gen) + " " + (cforms[3] if self.ru else cforms[1])
                return minus + text + extra
            if frac is not None and len(frac) <= 2 and cu[2] is not None:
                minor = cu[2] if self.ru else cu[3]
                cents = int(frac.ljust(2, "0"))
                parts = []
                if n or not cents:
                    parts.append(self.quantity(n, None, cforms, gen))
                if cents:
                    parts.append(self.quantity(cents, None, minor, gen))
                return minus + " ".join(parts) + extra
            return minus + self.quantity(n, frac, cforms, gen) + extra
        if mag:
            return minus + self._with_mag(n, frac, mag, gen) + extra
        return minus + self.quantity(n, frac, forms, gen, gender, acc_f) + extra

    def _with_mag(self, n: int, frac: str | None, mag: str, gen: bool) -> str:
        forms = _MAGS[mag] if self.ru else _MAGS_EN[mag]
        return self.quantity(n, frac, forms, gen)

    def _words(self, m: re.Match) -> str:
        if m.group("cyr"):
            return self.cyr_word(m.group("cyr"))
        tok = m.group("lat")
        hidden = tok.startswith(".")
        text = self.compound(tok.lstrip("."))
        if hidden:
            text = self.ph("hid") + " " + text
        sfx = m.group("sfx")
        if sfx:
            text += sfx[1:] if self.ru else " " + translit(sfx[1:])
        return text

    def _sym(self, m: re.Match) -> str:
        sym, s = m.group(0), m.string
        a, b = m.start(), m.end()
        before = s[a - 1] if a else " "
        after = s[b] if b < len(s) else " "
        spaced = before.isspace() and after.isspace()
        if sym in "()[]{}":
            return ", "
        if sym == "|":
            return ", "
        if sym in ("<", ">"):
            if spaced:
                return " " + (("меньше", "less than") if sym == "<" else ("больше", "greater than"))[self._i] + " "
            return " "
        if sym == "@":
            return " " + self.ph("at") + " " if (before.isalnum() or after.isspace()) else " "
        if sym == "#":
            return " " + self.ph("number") + " " if after.isdigit() else " "
        if sym in ("$", "~"):
            return " "
        if sym == "*":
            return " " + (("умножить на", "times")[self._i]) + " " if (before.isdigit() or after.isdigit() or spaced) else " "
        if sym == "/":
            return " " + self.ph("slash") + " "
        if sym == "^":
            return " " + _SYMBOLS["^"][self._i] + " "
        if sym in _GREEK:
            return " " + _GREEK[sym][self._i] + " "
        if sym in _SYMBOLS:
            return " " + _SYMBOLS[sym][self._i] + " "
        return " "

    def _pre(self, t: str) -> str:
        r = self.ru
        t = re.sub(r"(?<![\w+])C\+\+(?![\w+])", " си плюс плюс " if r else " see plus plus ", t)
        t = re.sub(r"(?<![\w#])C#", " си шарп " if r else " see sharp ", t)
        t = re.sub(r"(?<![\w#])F#", " эф шарп " if r else " eff sharp ", t)
        t = re.sub(r"(?<![\w.])\.NET\b", " дот нет " if r else " dot net ", t)
        t = re.sub(r"(?i)\band/or\b", " and or ", t)
        t = re.sub(r"(?i)(?<![\w.])e\.g\.?(?![\w])", " например, " if r else " for example, ", t)
        t = re.sub(r"(?i)(?<![\w.])i\.e\.?(?![\w])", " то есть, " if r else " that is, ", t)
        t = re.sub(r"(?i)\bw/o\b", " без " if r else " without ", t)
        if r:
            for pat, rep in (
                (r"(?i)\bи\s?т\.\s?д\.?", "и так далее"), (r"(?i)\bи\s?т\.\s?п\.?", "и тому подобное"),
                (r"(?i)\bт\.\s?е\.", "то есть"), (r"(?i)\bт\.\s?к\.", "так как"),
                (r"(?i)\bт\.\s?н\.", "так называемый"), (r"(?i)\bи\s?др\.", "и другие"),
                (r"(?i)\bи\s?пр\.", "и прочее"), (r"(?i)\bнапр\.", "например"),
            ):
                t = re.sub(pat, rep, t)
            money = {"руб": "рублей", "долл": "долларов", "коп": "копеек", "грн": "гривен"}
            t = re.sub(r"(?i)\b((?:тыс|млн|млрд)\.?\s+)(руб|долл|коп|грн)\.?(?![а-яё])",
                       lambda m: m.group(1) + money[m.group(2).lower()], t)
        t = re.sub(r"(?<![\w/])[~≈]\s?(?=[$€£]?\d)", self.ph("approx") + " ", t)
        t = re.sub(r"(?<![\w)\]+])\+(?=[$€£]?\d)", self.ph("plus") + " ", t)
        t = re.sub(r"(?<![\w.])[№#]\s?(?=\d)", self.ph("number") + " ", t)
        t = re.sub(r"(?<=\d)\s*\*\s*(?=\d)", " × ", t)
        t = re.sub(r"(?<![\w-])--?(?=[A-Za-z])", " ", t)  # флаги командной строки: -m, --filter
        return t

    def run(self, text: str) -> str:
        t = _normalize(text)
        if not t.strip():
            return ""
        t = self._pre(t)
        t = _URL_RE.sub(self._url, t)
        t = _EMAIL_RE.sub(self._email, t)
        t = _HEXLIT_RE.sub(self._hexlit, t)
        t = _SLASHDATE_RE.sub(self._slashdate, t)
        t = _PATH_RE.sub(self._path, t)
        t = _UUID_RE.sub(self._uuid, t)
        t = _HASH_RE.sub(self._hash, t)
        t = _BIGID_RE.sub(self._bigid, t)
        t = _ISO_RE.sub(self._iso, t)
        t = _DMY_RE.sub(self._dmy, t)
        t = _YEAR_RE.sub(self._year, t)
        t = _RANGE_RE.sub(self._range, t)
        t = _TIME_RE.sub(self._time, t)
        t = _RATIO_RE.sub(self._ratio, t)
        t = _VER_RE.sub(self._ver, t)
        t = _VER1_RE.sub(self._ver1, t)
        t = _DIM_RE.sub(self._dim, t)
        t = _FRACT_RE.sub(self._fract, t)
        t = _NUM_RE[self.ru].sub(self._num, t)
        t = _WORD_RE.sub(self._words, t)
        t = _SYM_RE.sub(self._sym, t)
        return self._finish(t)

    # ---- финальная чистка до алфавита модели -----------------------------
    def _finish(self, t: str) -> str:
        t = t.lower()
        # страховка: ничего латинского и цифрового не должно дойти до модели
        if self.ru:
            t = re.sub(r"[a-z][a-z']*", lambda m: self.word(m.group(0)).lower(), t)
        t = re.sub(r"\d+", lambda m: self.num_token(m.group(0)), t)
        t = re.sub(r"[а-яёіїєґ]+", lambda m: self.cyr_word(m.group(0)) if not self.ru else m.group(0), t)
        if self.ru:
            t = t.replace("і", "и").replace("ї", "йи").replace("є", "е").replace("ґ", "г")
            keep = r"[^а-яё ,.!?:;\-–…" + ST + "]"
        else:
            t = re.sub(r"(?<![a-z])'|'(?![a-z])", "", t)
            keep = r"[^a-z ,.!?:;\-–…']"
        t = re.sub(keep, " ", t)
        t = t.replace(ST, ST if self.ru else "")
        t = re.sub(r"\s+", " ", t)
        t = re.sub(r"\s*[-–]+\s+|\s+[-–]+\s*", " – ", t)  # тире с пробелами - пауза; дефис внутри слова остаётся
        t = re.sub(r"(?<![а-яёa-z])-+|-+(?![а-яёa-z])", " ", t)
        if not self.ru:
            t = t.replace("–", ",").replace("…", ".")  # в алфавите en нет ни тире, ни многоточия
        t = re.sub(r"\s*…\s*", "… ", t)
        t = re.sub(r"\.{2,}", ".", t)
        t = re.sub(r"\s+([,.!?:;…])", r"\1", t)
        t = re.sub(r"([,;:])\s*(?=[.!?…])", "", t)
        t = re.sub(r"([,.!?:;…])(?:\s*[,;:])+", r"\1", t)
        t = re.sub(r"([.!?…])\s*\.+", r"\1", t)
        t = re.sub(r"([,.!?:;…–])(?=[^\s,.!?:;…–])", r"\1 ", t)
        t = re.sub(r"\s+", " ", t).strip()
        t = re.sub(r"^[\s,.:;!?…–-]+", "", t)
        t = re.sub(r"[\s,;:–]+$", "", t)
        if self.ru:
            t = re.sub(ST + r"(?![аеёиоуыэюя])", "", t)
            t = t.replace(ST, "+")
        return t.strip()


def speakable(text: str, lang: str = "ru") -> str:
    """Любой текст агента -> строка только из символов алфавита модели Silero.

    lang: 'ru' (silero_v4_ru) или 'en' (silero_v3_en). Пустая строка - если произносить нечего
    (только эмодзи/разметка).
    """
    if text is None:
        return ""
    lang = "en" if str(lang).lower().startswith("en") else "ru"
    return _Speaker(lang).run(text)

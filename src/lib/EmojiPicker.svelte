<script module lang="ts">
  import type { IconName } from "./Icon.svelte";

  const RECENT_KEY = "project_alpha.recentEmoji";
  const RECENT_MAX = 24;

  type EmojiGroup = {
    id: string;
    title: string;
    icon: IconName;
    list: string;
  };

  const GROUPS: EmojiGroup[] = [
    {
      id: "smileys",
      title: "Смайлы",
      icon: "smile",
      list: "😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇 🙂 🙃 😉 😌 😍 🥰 😘 😗 😙 😚 😋 😛 😝 😜 🤪 🤨 🧐 🤓 😎 🥳 😏 😒 😞 😔 😟 😕 🙁 😣 😖 😫 😩 🥺 😢 😭 😤 😠 😡 🤬 🤯 😳 🥵 🥶 😱 😨 😰 😥 😓 🤗 🤔 🫡 🤭 🤫 🤥 😶 😐 😑 😬 🙄 😯 😦 😧 😮 😲 🥱 😴 🤤 😪 😵 🤐 🥴 🤢 🤮 🤧 😷 🤒 🤕 🤑 🤠 😈 👿 💀 👻 👽 🤖 💩 😺 😸 😹 😻 😼 😽 🙀 😿 😾",
    },
    {
      id: "gestures",
      title: "Жесты",
      icon: "hand",
      list: "👍 👎 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐 🖖 👋 🤝 🙏 👏 🙌 🫶 👐 🤲 💪 🦾 ✍️ 💅 🤳 👀 👁 🧠 🫀 👂 👃 👅 👄 💋",
    },
    {
      id: "hearts",
      title: "Сердца",
      icon: "heart",
      list: "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ❤️‍🔥 ❤️‍🩹 🔥 ✨ 🌟 ⭐ 💫 💥 💯",
    },
    {
      id: "nature",
      title: "Животные и природа",
      icon: "leaf",
      list: "🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🦆 🦅 🦉 🐺 🐗 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🐙 🦀 🐠 🐬 🐳 🦈 🌵 🌲 🌴 🌱 🍀 🍁 🌸 🌹 🌻 🌞 🌙 ⛅ 🌈 ❄️ ☔ 🌊",
    },
    {
      id: "food",
      title: "Еда",
      icon: "cup",
      list: "🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🌽 🥕 🥔 🍞 🧀 🥚 🍳 🥓 🍗 🍔 🍟 🍕 🌭 🌮 🍣 🍜 🍝 🍰 🎂 🍩 🍪 🍫 🍬 🍿 ☕ 🍵 🧃 🥤 🍺 🍷 🥂",
    },
    {
      id: "objects",
      title: "Занятия и предметы",
      icon: "star",
      list: "⚽ 🏀 🏈 🎾 🏐 🎮 🕹 🎲 🎯 🎳 🎸 🎧 🎤 🎬 🎨 🏆 🥇 🎁 🎉 🎊 🎈 💻 ⌨️ 🖥 📱 📷 💡 🔦 📚 📝 ✏️ 📌 📎 🔑 🔒 💰 💳 ⏰ 🚗 ✈️ 🚀 🏠 ⛺",
    },
    {
      id: "symbols",
      title: "Символы",
      icon: "hash",
      list: "✅ ❌ ⭕ ❗ ❓ ‼️ ⁉️ 💤 🆗 🆒 🆕 🔝 ➕ ➖ ✖️ ➗ ♾ 💲 ©️ ®️ ™️ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ ⬆️ ⬇️ ⬅️ ➡️ 🔄 🔁 ▶️ ⏸ ⏹",
    },
  ];

  const KEYWORDS: Record<string, string> = {
    // Smileys
    "😀": "улыбка радость веселье смех smile grin happy",
    "😃": "широкая улыбка радость smile happy grin",
    "😄": "смех радость улыбка laugh smile happy",
    "😁": "оскал улыбка радость зубы grin beam",
    "😆": "хохот смех жмурюсь laugh squinting xd",
    "😅": "неловкий смех пот улыбка sweat smile relief",
    "😂": "слезы смех ржач lol laugh tears joy",
    "🤣": "смех рофл катаюсь lol rofl floor",
    "😊": "смущение улыбка мило румянец blush smile warm",
    "😇": "нимб ангел святой добрый angel halo innocent",
    "🙂": "легкая улыбка приветливо slightly smiling",
    "🙃": "перевернутая улыбка ирония сарказм upside down",
    "😉": "подмигивание флирт wink",
    "😌": "облегчение спокойствие умиротворение relieved calm",
    "😍": "влюблен сердце глаза обожаю love heart eyes",
    "🥰": "любовь нежность сердца милота smiling hearts love",
    "😘": "поцелуй воздушный сердце kiss love",
    "😗": "поцелуй свист kiss",
    "😙": "поцелуй улыбка kiss smiling",
    "😚": "поцелуй смущение kiss closed eyes",
    "😋": "вкусно облизываюсь еда yum delicious tongue",
    "😛": "язык дразнюсь шутка tongue playful",
    "😝": "язык прикол смешно squinting tongue",
    "😜": "подмигивание язык дурачусь wink tongue crazy",
    "🤪": "безумие сумасшедший дурачусь zany wacky crazy",
    "🤨": "подозрение бровь сомнение raised eyebrow skeptic",
    "🧐": "монокль проверка анализ monocle inspect",
    "🤓": "ботаник умник очки nerd geek glasses",
    "😎": "крутой очки стиль cool sunglasses",
    "🥳": "праздник день рождения вечеринка party celebrate",
    "😏": "ухмылка хитро флирт smirk sly",
    "😒": "недовольство скука равнодушие unamused meh",
    "😞": "разочарование грусть уныние disappointed sad",
    "😔": "задумчивость печаль грусть pensive sad",
    "😟": "тревога волнение беспокойство worried anxious",
    "😕": "недоумение растерянность confused puzzled",
    "🙁": "грусть хмурый печаль slightly frowning sad",
    "😣": "мучение усилие страдание persevere struggle",
    "😖": "смятение досада кривляюсь confounded frustrated",
    "😫": "усталость изнеможение tired exhausted",
    "😩": "усталость стон отчаяние weary exhausted",
    "🥺": "умоляю жалобно милые глаза pleading puppy eyes",
    "😢": "грусть слеза плач sad cry tear",
    "😭": "рыдание плач слезы громко cry sob tears",
    "😤": "пар из носа злость триумф triumph steam huff",
    "😠": "злость гнев сердитый angry mad",
    "😡": "ярость гнев красный сердитый enraged angry furious",
    "🤬": "ругань мат ярость цензура swearing cursing angry",
    "🤯": "взрыв мозга шок поражен mind blown exploding",
    "😳": "смущение шок румянец flushed embarrassed",
    "🥵": "жара жарко пот горячо hot heat sweat",
    "🥶": "холод мороз замерз лед cold freezing frozen",
    "😱": "ужас страх крик шок scream fear shock",
    "😨": "испуг страх боязнь fearful scared",
    "😰": "тревога холодный пот паника anxious sweat nervous",
    "😥": "печаль облегчение слеза sad relieved sweat",
    "😓": "усталость неловко пот downcast sweat",
    "🤗": "объятия обнимаю тепло hug hugging",
    "🤔": "думаю мысль размышление think thinking hmm",
    "🫡": "честь салют есть сэр salute respect",
    "🤭": "хихикаю прикрыл рот ой hand over mouth giggle oops",
    "🤫": "тихо секрет тсс shush quiet secret",
    "🤥": "ложь вранье пиноккио нос lying pinocchio lie",
    "😶": "без рта молчание тишина no mouth silent",
    "😐": "нейтрально без эмоций покерфейс neutral poker face",
    "😑": "безразличие скука выражение expressionless blank",
    "😬": "гримаса неловкость зубы grimace awkward",
    "🙄": "закатил глаза скепсис eye roll whatever",
    "😯": "удивление ой тихо hushed surprised",
    "😦": "удивление тревога открытый рот frowning open mouth",
    "😧": "страдание тревога ужас anguished worried",
    "😮": "удивление ого о open mouth wow surprised",
    "😲": "изумление шок ах astonished shocked",
    "🥱": "зевота скука спать хочу yawn sleepy bored",
    "😴": "сон спать устал храп sleep sleeping zzz",
    "🤤": "слюнки вкусно мечтаю drool drooling",
    "😪": "сонливость усталость sleepy tired",
    "😵": "головокружение нокаут шок dizzy knocked out",
    "🤐": "молния на рту секрет молчу zipper mouth secret",
    "🥴": "опьянение головокружение кривой woozy dizzy drunk",
    "🤢": "тошнота фу плохо nauseated sick green",
    "🤮": "рвота тошнит фу vomit puke sick",
    "🤧": "чих простуда платок sneeze cold sick",
    "😷": "маска болезнь врач mask sick medical",
    "🤒": "температура градусник болезнь thermometer fever sick",
    "🤕": "бинт травма повязка bandage hurt injured",
    "🤑": "деньги богач доллары money mouth rich",
    "🤠": "ковбой шляпа вестерн cowboy hat western",
    "😈": "чертик дьявол хитрый улыбка smiling devil imp",
    "👿": "бес злой дьявол angry devil imp",
    "💀": "череп смерть смешно скелет skull dead skeleton",
    "👻": "призрак привидение бу ghost boo halloween",
    "👽": "пришелец инопланетянин нло alien ufo space",
    "🤖": "робот бот ии машина robot bot ai",
    "💩": "какашка кучка poop pile",
    "😺": "улыбающийся кот кошка grin cat smiling",
    "😸": "радостный кот смех grinning cat happy",
    "😹": "кот смеется до слез joy cat tears laugh",
    "😻": "влюбленный кот сердца heart eyes cat love",
    "😼": "хитрый кот ухмылка wry cat smirk",
    "😽": "кот поцелуй kissing cat",
    "🙀": "испуганный кот шок weary cat scream",
    "😿": "плачущий кот грусть crying cat sad",
    "😾": "сердитый кот злость pouting cat angry",

    // Gestures
    "👍": "лайк класс да хорошо палец вверх thumbs up like ok",
    "👎": "дизлайк плохо нет палец вниз thumbs down dislike",
    "👌": "ок хорошо отлично о кей ok hand perfect",
    "🤌": "щепотка жест италия вопрос pinched fingers italian",
    "🤏": "чуть чуть немного мало pinching hand tiny small",
    "✌️": "мир победа привет виктория victory peace two",
    "🤞": "удача скрещенные пальцы надежда crossed fingers luck",
    "🫰": "щелчок сердце деньги пальцы snap finger heart money",
    "🤟": "люблю тебя жест рок love you gesture",
    "🤘": "рок коза металл круто rock on horns metal",
    "🤙": "позвони мне шака круто call me shaka",
    "👈": "влево указатель палец point left",
    "👉": "вправо указатель палец point right",
    "👆": "вверх указатель палец point up",
    "👇": "вниз указатель палец point down",
    "☝️": "внимание вверх один палец index up one",
    "✋": "стоп ладонь рука привет raised hand stop high five",
    "🤚": "тыльная сторона ладони стоп raised back hand",
    "🖐": "раскрытая ладонь пять пальцев splayed hand five",
    "🖖": "вулканский салют спок vulcan salute spock",
    "👋": "привет пока рука машу wave hello bye",
    "🤝": "рукопожатие сделка договор handshake deal agree",
    "🙏": "пожалуйста спасибо молитва просьба pray please thanks",
    "👏": "аплодисменты браво хлопать clap applause bravo",
    "🙌": "ура руки вверх праздник raising hands celebrate",
    "🫶": "сердце из рук любовь heart hands love",
    "👐": "открытые ладони объятия open hands hug",
    "🤲": "ладони вместе прошу palms up together",
    "💪": "сила мышцы бицепс мощь muscle strong flexed",
    "🦾": "киберрука протез сила робот mechanical arm bionic",
    "✍️": "пишу рука ручка заметка writing hand write",
    "💅": "маникюр ногти уход стиль nail polish manicure",
    "🤳": "селфи телефон фото selfie phone",
    "👀": "глаза смотрю взгляд слежу eyes look watch",
    "👁": "глаз око наблюдение eye look",
    "🧠": "мозг ум интеллект идея brain smart mind",
    "🫀": "анатомическое сердце пульс жизнь anatomical heart organ",
    "👂": "ухо слушаю слышу ear listen hear",
    "👃": "нос запах нюх nose smell",
    "👅": "язык вкус дразнюсь tongue taste",
    "👄": "губы рот поцелуй mouth lips",
    "💋": "след поцелуя губы помада kiss mark lips",

    // Hearts & Energy
    "❤️": "красное сердце любовь люблю red heart love",
    "🧡": "оранжевое сердце тепло orange heart love",
    "💛": "желтое сердце дружба yellow heart love",
    "💚": "зеленое сердце природа green heart love",
    "💙": "синее сердце доверие blue heart love",
    "💜": "фиолетовое сердце purple heart love",
    "🖤": "черное сердце стиль black heart love",
    "🤍": "белое сердце чистота white heart love",
    "🤎": "коричневое сердце уют brown heart love",
    "💔": "разбитое сердце боль печаль broken heart",
    "❣️": "сердце восклицание любовь heart exclamation",
    "💕": "два сердца любовь two hearts love",
    "💞": "кружащиеся сердца любовь revolving hearts",
    "💓": "бьющееся сердце пульс beating heart",
    "💗": "растущее сердце любовь growing heart",
    "💖": "сияющее сердце искра любовь sparkling heart",
    "💘": "сердце со стрелой купидон амур heart arrow cupid",
    "💝": "сердце с лентой подарок heart ribbon gift",
    "💟": "украшение сердце рамка heart decoration",
    "❤️‍🔥": "горящее сердце страсть огонь heart on fire passion",
    "❤️‍🩹": "заживающее сердце бинт восстановление mending heart heal",
    "🔥": "огонь пламя круто пожар жара fire flame hot lit",
    "✨": "искры блеск магия сияние sparkles magic shine",
    "🌟": "сияющая звезда блеск glowing star",
    "⭐": "звезда рейтинг избранное star favorite",
    "💫": "головокружение звезда комета dizzy star sparkle",
    "💥": "взрыв бум столкновение collision boom bang",
    "💯": "сто процентов идеально точно hundred 100 perfect",

    // Nature & Animals
    "🐶": "собака пес щенок dog puppy",
    "🐱": "кот кошка котик мяу cat kitty",
    "🐭": "мышь мышка грызун mouse",
    "🐹": "хомяк хомячок hamster",
    "🐰": "кролик заяц зайчик rabbit bunny",
    "🦊": "лиса лисица хитрая fox",
    "🐻": "медведь мишка bear",
    "🐼": "панда медведь бамбук panda",
    "🐨": "коала австралия koala",
    "🐯": "тигр хищник полосы tiger",
    "🦁": "лев царь зверей грива lion",
    "🐮": "корова бык молоко cow",
    "🐷": "свинья поросенок хрю pig",
    "🐸": "лягушка жаба ква frog",
    "🐵": "обезьяна мартышка monkey",
    "🙈": "не вижу обезьяна стыд see no evil monkey",
    "🙉": "не слышу обезьяна hear no evil monkey",
    "🙊": "не говорю обезьяна секрет speak no evil monkey",
    "🐔": "курица петух птица chicken",
    "🐧": "пингвин птица линукс penguin linux",
    "🐦": "птица птичка чирик bird",
    "🦆": "утка кря птица duck",
    "🦅": "орел птица свобода eagle",
    "🦉": "сова филин мудрость ночь owl",
    "🐺": "волк зверь стая wolf",
    "🐗": "кабан вепрь boar",
    "🐴": "лошадь конь скакун horse",
    "🦄": "единорог магия сказка лошадь unicorn magic",
    "🐝": "пчела мед насекомое bee honey",
    "🦋": "бабочка крылья лето butterfly",
    "🐌": "улитка медленно раковина snail slow",
    "🐞": "божья коровка жук удача ladybug bug",
    "🐢": "черепаха медленно панцирь turtle slow",
    "🐍": "змея питон гадюка snake python",
    "🐙": "осьминог море щупальца octopus",
    "🦀": "краб рак море раст crab rust",
    "🐠": "рыба рыбка тропическая море fish tropical",
    "🐬": "дельфин море океан dolphin",
    "🐳": "кит фонтан океан whale ocean",
    "🦈": "акула океан хищник shark",
    "🌵": "кактус пустыня колючка cactus desert",
    "🌲": "елка ель сосна дерево лес evergreen tree pine",
    "🌴": "пальма пляж отпуск тропики palm tree beach",
    "🌱": "росток всходы весна растение seedling sprout",
    "🍀": "клевер четыре листа удача clover luck",
    "🍁": "кленовый лист осень канада maple leaf autumn",
    "🌸": "сакура цветок весна вишня cherry blossom flower",
    "🌹": "роза цветок букет любовь rose flower",
    "🌻": "подсолнух цветок лето солнце sunflower",
    "🌞": "солнце лицо лето тепло sun face",
    "🌙": "луна полумесяц ночь сон moon crescent night",
    "⛅": "солнце за облаком погода partly cloudy weather",
    "🌈": "радуга цвета небо rainbow",
    "❄️": "снежинка снег зима холод snowflake snow winter",
    "☔": "зонт дождь погода капли umbrella rain",
    "🌊": "волна море океан вода wave ocean sea",

    // Food & Drink
    "🍏": "зеленое яблоко фрукт green apple fruit",
    "🍎": "красное яблоко фрукт red apple fruit",
    "🍐": "груша фрукт pear fruit",
    "🍊": "мандарин апельсин цитрус tangerine orange citrus",
    "🍋": "лимон кислый цитрус lemon citrus",
    "🍌": "банан фрукт banana fruit",
    "🍉": "арбуз лето ягода watermelon summer",
    "🍇": "виноград фрукт гроздь grapes",
    "🍓": "клубника ягода лето strawberry berry",
    "🫐": "черника голубика ягода blueberry berry",
    "🍒": "вишня черешня ягоды cherries",
    "🍑": "персик фрукт peach fruit",
    "🥭": "манго тропический фрукт mango fruit",
    "🍍": "ананас тропический фрукт pineapple fruit",
    "🥥": "кокос орех тропики coconut",
    "🥝": "киви фрукт зеленый kiwi fruit",
    "🍅": "помидор томат овощ tomato",
    "🥑": "авокадо зеленый овощ avocado",
    "🥦": "брокколи капуста овощ broccoli",
    "🌽": "кукуруза початок овощ corn",
    "🥕": "морковь морковка овощ carrot",
    "🥔": "картошка картофель овощ potato",
    "🍞": "хлеб батон выпечка bread",
    "🧀": "сыр кусок еда cheese",
    "🥚": "яйцо завтрак egg",
    "🍳": "яичница сковорода завтрак cooking fried egg",
    "🥓": "бекон мясо завтрак bacon",
    "🍗": "куриная ножка мясо еда poultry leg chicken",
    "🍔": "бургер гамбургер фастфуд еда burger hamburger",
    "🍟": "картошка фри фастфуд fries french",
    "🍕": "пицца еда италия pizza",
    "🌭": "хот дог сосиска булка hot dog",
    "🌮": "тако мексика еда taco",
    "🍣": "суши роллы япония рыба sushi",
    "🍜": "лапша рамен суп азия ramen noodles",
    "🍝": "паста спагетти макароны spaghetti pasta",
    "🍰": "кусок торта пирожное десерт shortcake cake dessert",
    "🎂": "торт со свечами день рождения birthday cake",
    "🍩": "пончик донат сладкое donut doughnut",
    "🍪": "печенье куки сладкое cookie",
    "🍫": "шоколад плитка сладкое chocolate",
    "🍬": "конфета сладость candy sweet",
    "🍿": "попкорн кино закуска popcorn movie",
    "☕": "кофе чай кружка утро горячий coffee tea hot",
    "🍵": "зеленый чай матча чашка tea matcha cup",
    "🧃": "сок коробка трубочка напиток juice box",
    "🥤": "стакан с трубочкой напиток газировка cup straw soda",
    "🍺": "пиво кружка бар beer mug",
    "🍷": "вино бокал красный wine glass",
    "🥂": "шампанское бокалы тост праздник clinking glasses cheers",

    // Activities & Objects
    "⚽": "футбол мяч спорт soccer football ball",
    "🏀": "баскетбол мяч спорт basketball ball",
    "🏈": "американский футбол мяч спорт american football",
    "🎾": "теннис мяч спорт tennis ball",
    "🏐": "волейбол мяч спорт volleyball ball",
    "🎮": "геймпад игры консоль приставка video game controller",
    "🕹": "джойстик аркада ретро игры joystick arcade",
    "🎲": "кубик кости настольная игра удача dice game",
    "🎯": "мишень цель дартс попадание target bullseye dart",
    "🎳": "боулинг кегли шар игра bowling",
    "🎸": "гитара музыка рок инструмент guitar music",
    "🎧": "наушники музыка аудио звук headphones music",
    "🎤": "микрофон песня караоке голос microphone sing",
    "🎬": "хлопушка кино фильм съемка clapper movie film",
    "🎨": "палитра краски искусство рисование palette art paint",
    "🏆": "кубок победа трофей награда trophy win award",
    "🥇": "золотая медаль первое место победа gold medal first",
    "🎁": "подарок коробка сюрприз праздник gift present",
    "🎉": "хлопушка праздник ура вечеринка party popper celebrate",
    "🎊": "конфетти шар праздник confetti ball celebrate",
    "🎈": "воздушный шарик праздник balloon party",
    "💻": "ноутбук компьютер код работа laptop computer code",
    "⌨️": "клавиатура печать компьютер keyboard typing",
    "🖥": "монитор компьютер экран рабочий стол desktop computer monitor",
    "📱": "телефон смартфон мобильный phone smartphone mobile",
    "📷": "фотоаппарат камера снимок фото camera photo",
    "💡": "лампочка идея свет озарение light bulb idea",
    "🔦": "фонарик свет поиск flashlight torch",
    "📚": "книги учеба чтение библиотека books study read",
    "📝": "заметка блокнот запись письмо memo note write",
    "✏️": "карандаш писать рисовать правка pencil write edit",
    "📌": "кнопка закрепить булавка пин pushpin pin",
    "📎": "скрепка файл вложение paperclip attach",
    "🔑": "ключ пароль доступ секрет key password access",
    "🔒": "замок безопасность защита закрыто lock security private",
    "💰": "мешок денег финансы богатство money bag cash",
    "💳": "банковская карта оплата покупка credit card pay",
    "⏰": "будильник время часы утро alarm clock time",
    "🚗": "машина автомобиль авто поездка car auto drive",
    "✈️": "самолет полет путешествие отпуск airplane flight travel",
    "🚀": "ракета космос запуск поехали старт rocket launch space",
    "🏠": "дом жилье уют семья home house",
    "⛺": "палатка поход кемпинг природа tent camping",

    // Symbols
    "✅": "галочка готово верно да подтверждено check done yes",
    "❌": "крестик ошибка нет отмена удалить cross no error cancel",
    "⭕": "красный круг кольцо верно ноль hollow circle ring",
    "❗": "восклицательный знак внимание важно alert exclamation",
    "❓": "вопросительный знак вопрос непонятно question mark",
    "‼️": "двойной восклицательный знак срочно double exclamation",
    "⁉️": "восклицание и вопрос удивление exclamation question",
    "💤": "сон тихо сплю zzz sleep",
    "🆗": "кнопка ок хорошо согласен ok button",
    "🆒": "круто стиль класс cool button",
    "🆕": "новое новинка свежее new button",
    "🔝": "топ вверх лучший top arrow",
    "➕": "плюс сложение добавить plus add",
    "➖": "минус вычитание убрать minus subtract",
    "✖️": "умножение крест закрыть multiply cross",
    "➗": "деление разделить divide",
    "♾": "бесконечность вечность цикл infinity forever",
    "💲": "доллар цена деньги валюта dollar money currency",
    "©️": "копирайт авторское право copyright",
    "®️": "зарегистрированный знак бренд registered trademark",
    "™️": "торговая марка бренд trademark tm",
    "🔴": "красный круг точка статус red circle dot",
    "🟠": "оранжевый круг точка orange circle dot",
    "🟡": "желтый круг точка yellow circle dot",
    "🟢": "зеленый круг онлайн статус green circle online",
    "🔵": "синий круг точка blue circle dot",
    "🟣": "фиолетовый круг точка purple circle dot",
    "⚫": "черный круг точка black circle dot",
    "⚪": "белый круг точка white circle dot",
    "⬆️": "стрелка вверх up arrow",
    "⬇️": "стрелка вниз down arrow",
    "⬅️": "стрелка влево left arrow",
    "➡️": "стрелка вправо right arrow",
    "🔄": "обновить повтор синхронизация цикл refresh sync reload",
    "🔁": "повтор по кругу цикл repeat loop",
    "▶️": "воспроизвести старт плей play button",
    "⏸": "пауза приостановить pause button",
    "⏹": "стоп остановить stop button",
  };

  function emojiAriaLabel(emoji: string): string {
    const kw = KEYWORDS[emoji];
    if (!kw) return `Эмодзи ${emoji}`;
    const primary = kw.split(" ")[0];
    return primary ? `Эмодзи ${emoji}, ${primary}` : `Эмодзи ${emoji}`;
  }

  function gifAccessibleLabel(
    gif: { width?: number; height?: number },
    index: number,
    total: number,
  ): string {
    const dims = gif.width && gif.height ? `, ${gif.width}×${gif.height}` : "";
    return `Отправить GIF ${index + 1} из ${total}${dims}`;
  }

  const FAVORITES_KEY = "project_alpha.favoriteEmojis";
  const FAVORITES_MAX = 36;

  const PARSED_GROUPS = GROUPS.map((g) => ({
    id: g.id,
    title: g.title,
    emojis: g.list.split(" "),
  }));
</script>

<script lang="ts">
  import Icon from "./Icon.svelte";
  import { onMount, tick, untrack } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { pageVisible } from "./viewport.svelte";
  import {
    api,
    describeError,
    pickerMediaThumbsCached,
    pickerMediaThumbUrl,
    pickerMediaAnimation,
    type SavedGifItem,
    type StickerItem,
    type StickerSetSummary,
  } from "./ipc";
  import { createPillSpring } from "./liquidGlass";
  import { startPanelMedia } from "./panelMediaPlayer";
  import { saveSettings, settings } from "./settings.svelte";
  import { overlayAboveDrawerOpen } from "./overlay";
  import {
    acquirePanelPlayerPool,
    PanelPlayerPool,
    releasePanelPlayerPool,
  } from "./panelPlayerPool.svelte";

  /**
   * Unified Emoji, Sticker & GIF picker. Emoji glyphs come from the system
   * font (0 IPC); Stickers & GIFs load lazily only when their tab is opened.
   */
  let {
    onpick,
    onclose,
    slot = undefined,
    onpicksticker = undefined,
    onpickgif = undefined,
  }: {
    onpick: (emoji: string) => void;
    onclose: () => void;
    slot?: string;
    onpicksticker?: (docId: string) => void;
    onpickgif?: (docId: string) => void;
  } = $props();

  type PickerTab = "emoji" | "stickers" | "gifs";
  let pickerTab = $state<PickerTab>("emoji");
  const hasMediaTabs = $derived(Boolean(onpicksticker || onpickgif));

  const STICKER_PAGE = 32;
  const GIF_PAGE = 24;

  let stickerSets = $state.raw<StickerSetSummary[]>([]);
  let activeSetId = $state<string | null>(null);
  let stickerItems = $state.raw<StickerItem[]>([]);
  let stickerLimit = $state(STICKER_PAGE);
  let stickerLoading = $state(false);
  let stickerError = $state("");
  const PACK_CACHE_LIMIT = 12;
  const setItemsCache = new Map<string, StickerItem[] | Promise<StickerItem[]>>();

  let savedGifs = $state.raw<SavedGifItem[]>([]);
  let gifLimit = $state(GIF_PAGE);
  let gifsLoaded = false;
  let gifsLoading = $state(false);
  let gifsError = $state("");
  // Keep only the active page. Separate lazy slices can pin another
  // account's metadata until the inactive tab is opened again.
  const visibleMedia: readonly { docId: string; alt?: string; animated?: boolean; video?: boolean; width?: number; height?: number }[] = $derived(
    pickerTab === "stickers" ? stickerItems.slice(0, stickerLimit) :
    pickerTab === "gifs" ? savedGifs.slice(0, gifLimit) : [],
  );

  const THUMB_MAP_LIMIT = 96;
  const THUMB_CONCURRENCY = 4;
  const thumbMap = new SvelteMap<string, string | null>();
  const thumbQueue: string[] = [];
  let pendingThumbs = new Set<string>();
  let pickerDestroyed = false;

  // Static rasters survive quick reopens; only visible pool leases own decoders.
  let playerPool: PanelPlayerPool | null = null;
  let playerPoolSlot: string | undefined;
  let playerSyncQueued = false;
  const playerCleanup = new Map<string, () => void>();
  const playerNodes = new Map<string, HTMLElement>();

  function queuePanelPlayerSync() {
    if (playerSyncQueued || pickerDestroyed) return;
    playerSyncQueued = true;
    void tick().then(() => {
      playerSyncQueued = false;
      if (!pickerDestroyed) syncPanelPlayers();
    });
  }

  function syncPanelPlayers() {
    if (!playerPool || !panel) return;
    const next = new Map<string, HTMLElement>();
    for (const node of panel.querySelectorAll<HTMLElement>("[data-panel-player-id]")) {
      const id = node.dataset.panelPlayerId;
      if (id && node.dataset.panelAnimated === "true") next.set(id, node);
    }
    for (const [id, cleanup] of playerCleanup) {
      if (next.get(id) === playerNodes.get(id)) continue;
      cleanup();
      playerCleanup.delete(id);
      playerNodes.delete(id);
    }
    for (const [id, node] of next) {
      if (playerNodes.get(id) === node) continue;
      const cleanup = playerPool.register(id, node, {
        frameSize: node.classList.contains("gif-cell") ? 96 : 64,
        start: (signal) => {
          const pool = playerPool!;
          const loadSlot = slot;
          const docId = id.slice(id.indexOf(":") + 1);
          return startPanelMedia(node, signal, () => pickerMediaAnimation(docId, loadSlot),
            pool.frames, id, node.classList.contains("gif-cell") ? 96 : 64);
        },
        showStatic: (frame) => {
          const image = node.querySelector<HTMLImageElement>(".picker-thumb");
          const original = image?.dataset.panelOriginalSrc;
          if (!image || !original) return;
          const source = frame?.kind === "url" ? frame.url : original;
          if (image.getAttribute("src") !== source) image.src = source;
        },
      });
      playerCleanup.set(id, cleanup);
      playerNodes.set(id, node);
      const image = node.querySelector<HTMLImageElement>(".picker-thumb");
      if (image) capturePickerThumb(id, image);
    }
  }

  function capturePickerThumb(id: string, image: HTMLImageElement) {
    const pool = playerPool;
    if (!pool || !image.complete || !image.naturalWidth) return;
    const size = image.closest(".gif-cell") ? 96 : 64;
    if (pool.frames.get(id, size)) return;
    void pool.frames.capture(id, image, size).then((frame) => {
      if (frame && playerPool === pool) pool.refresh(id);
    });
  }

  function closePicker() {
    if (playerPool) releasePanelPlayerPool(playerPool);
    onclose();
  }

  function clearMediaCache() {
    pendingThumbs = new Set();
    thumbQueue.length = 0;
    thumbMap.clear();
    setItemsCache.clear();
  }

  $effect(() => {
    void slot;
    if (playerPool && playerPoolSlot !== slot) {
      for (const cleanup of playerCleanup.values()) cleanup();
      playerCleanup.clear();
      playerNodes.clear();
      releasePanelPlayerPool(playerPool);
      playerPool = acquirePanelPlayerPool(slot ?? "default");
      playerPoolSlot = slot;
    }
    clearMediaCache();
    stickerSets = [];
    activeSetId = null;
    stickerItems = [];
    stickerLimit = STICKER_PAGE;
    stickerLoading = false;
    stickerError = "";
    savedGifs = [];
    gifLimit = GIF_PAGE;
    gifsLoaded = false;
    gifsLoading = false;
    gifsError = "";
    accountGen += 1;
    setLoadSeq += 1;
    untrack(() => {
      if (pickerTab === "stickers") void openStickersTab();
      else if (pickerTab === "gifs") void openGifsTab();
    });
  });

  // A response only updates its own tile. In-flight requests can finish
  // across a page or tab change, but never write into another account.
  async function runThumbWorker() {
    const pending = pendingThumbs;
    const loadSlot = slot;
    while (thumbQueue.length) {
      const id = thumbQueue.pop()!;
      pending.add(id);
      const url = await pickerMediaThumbUrl(id, loadSlot);
      pending.delete(id);
      if (pickerDestroyed || pending !== pendingThumbs || loadSlot !== slot) return;
      if (url && thumbMap.has(id)) thumbMap.set(id, url);
    }
  }

  let thumbBatchSeq = 0;

  function queuePickerThumbs(items: readonly { docId: string }[]) {
    thumbQueue.length = 0;
    const seq = ++thumbBatchSeq;
    const wanted = new Set(items.map((item) => item.docId));
    const missing: string[] = [];
    for (const id of wanted) {
      if (thumbMap.get(id)) continue;
      // Reserve a per-key subscription before the first image resolves.
      thumbMap.set(id, null);
      if (!pendingThumbs.has(id)) missing.push(id);
    }
    // Keep every tile on the active page, even when it exceeds the cache budget.
    if (thumbMap.size > THUMB_MAP_LIMIT) {
      for (const id of thumbMap.keys()) {
        if (!wanted.has(id)) thumbMap.delete(id);
        if (thumbMap.size <= THUMB_MAP_LIMIT) break;
      }
    }
    const enqueueRemaining = (ids: string[]) => {
      if (pickerDestroyed || seq !== thumbBatchSeq || !pageVisible()) return;
      for (let i = ids.length - 1; i >= 0; i--) {
        const id = ids[i];
        if (!thumbMap.get(id) && !pendingThumbs.has(id)) thumbQueue.push(id);
      }
      const needed = Math.min(THUMB_CONCURRENCY - pendingThumbs.size, thumbQueue.length);
      for (let i = 0; i < needed; i++) void runThumbWorker();
    };
    const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (inTauri && missing.length > 1) {
      const loadSlot = slot;
      const pending = pendingThumbs;
      void pickerMediaThumbsCached(missing, loadSlot).then((hits) => {
        if (pickerDestroyed || seq !== thumbBatchSeq || pending !== pendingThumbs || loadSlot !== slot) return;
        const stillMissing: string[] = [];
        for (const id of missing) {
          const url = hits[id];
          if (url && thumbMap.has(id)) thumbMap.set(id, url);
          else stillMissing.push(id);
        }
        enqueueRemaining(stillMissing);
      });
      return;
    }
    enqueueRemaining(missing);
  }

  $effect(() => {
    const items = visibleMedia;
    if (!pageVisible()) { thumbQueue.length = 0; queuePanelPlayerSync(); return; }
    untrack(() => {
      queuePickerThumbs(items);
      queuePanelPlayerSync();
    });
  });

  function loadMoreStickers() {
    stickerLimit = Math.min(stickerItems.length, stickerLimit + STICKER_PAGE);
  }

  function loadMoreGifs() {
    gifLimit = Math.min(savedGifs.length, gifLimit + GIF_PAGE);
  }

  function handleMediaScroll(kind: "stickers" | "gifs", event: Event) {
    const el = event.currentTarget as HTMLElement | null;
    if (!el) return;
    if (el.scrollTop + el.clientHeight < el.scrollHeight - 160) return;
    if (kind === "stickers") loadMoreStickers();
    else loadMoreGifs();
  }

  async function openStickersTab() {
    pickerTab = "stickers";
    if (stickerSets.length > 0) {
      if (stickerItems.length) return;
      if (!stickerLoading) {
        const target = stickerSets.find((s) => s.id === activeSetId) ?? stickerSets[0];
        if (target) await selectStickerSet(target);
      }
      return;
    }
    if (stickerLoading) return;
    const loadSlot = slot;
    const loadGen = accountGen;
    const listSeq = setLoadSeq;
    stickerLoading = true;
    stickerError = "";
    try {
      const sets = await api.stickerSetsList(loadSlot);
      if (pickerDestroyed || slot !== loadSlot || accountGen !== loadGen) return;
      stickerSets = sets;
      if (sets.length > 0) {
        await selectStickerSet(sets[0]);
      }
    } catch (err) {
      if (!pickerDestroyed && slot === loadSlot && accountGen === loadGen) stickerError = describeError(err);
    } finally {
      if (!pickerDestroyed && slot === loadSlot && accountGen === loadGen && listSeq === setLoadSeq) {
        stickerLoading = false;
      }
    }
  }

  let accountGen = 0;
  let setLoadSeq = 0;

  async function selectStickerSet(set: StickerSetSummary) {
    const seq = ++setLoadSeq;
    const loadSlot = slot;
    const loadGen = accountGen;
    activeSetId = set.id;
    stickerError = "";
    stickerLimit = STICKER_PAGE;
    const current = () => !pickerDestroyed && slot === loadSlot && accountGen === loadGen && seq === setLoadSeq;
    let cached = setItemsCache.get(set.id);
    try {
      // Keep the most recently visited packs and share in-flight requests
      // when the user switches away from a slow pack and comes back.
      if (cached) setItemsCache.delete(set.id);
      else cached = api.stickerSetItems(set.id, set.accessHash, loadSlot);
      setItemsCache.set(set.id, cached);
      if (setItemsCache.size > PACK_CACHE_LIMIT) {
        setItemsCache.delete(setItemsCache.keys().next().value!);
      }
      if (Array.isArray(cached)) {
        stickerItems = cached;
        return;
      }
      stickerItems = [];
      stickerLoading = true;
      const items = await cached;
      if (setItemsCache.get(set.id) === cached) setItemsCache.set(set.id, items);
      if (current()) stickerItems = items;
    } catch (err) {
      if (setItemsCache.get(set.id) === cached) setItemsCache.delete(set.id);
      if (current()) stickerError = describeError(err);
    } finally {
      if (current()) stickerLoading = false;
    }
  }

  async function openGifsTab() {
    pickerTab = "gifs";
    if (gifsLoaded || gifsLoading) return;
    const loadSlot = slot;
    const loadGen = accountGen;
    gifsLoading = true;
    gifsError = "";
    try {
      const items = await api.savedGifsList(loadSlot);
      if (pickerDestroyed || slot !== loadSlot || accountGen !== loadGen) return;
      savedGifs = items;
      gifsLoaded = true;
      gifLimit = GIF_PAGE;
    } catch (err) {
      if (!pickerDestroyed && slot === loadSlot && accountGen === loadGen) gifsError = describeError(err);
    } finally {
      if (!pickerDestroyed && slot === loadSlot && accountGen === loadGen) gifsLoading = false;
    }
  }

  function pickSticker(docId: string) {
    onpicksticker?.(docId);
    if (!settings.emojiKeepOpen) closePicker();
  }

  function pickGif(docId: string) {
    onpickgif?.(docId);
    if (!settings.emojiKeepOpen) closePicker();
  }

  function loadEmojiList(key: string, limit: number): string[] {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (!Array.isArray(parsed)) return [];
      return [...new Set(parsed.filter((emoji): emoji is string => typeof emoji === "string" && emoji.length > 0))].slice(0, limit);
    } catch {
      return [];
    }
  }

  const initialRecent = loadEmojiList(RECENT_KEY, RECENT_MAX);
  const initialFavorites = loadEmojiList(FAVORITES_KEY, FAVORITES_MAX);
  let recent = $state.raw(initialRecent);
  let favorites = $state.raw(initialFavorites);
  let query = $state("");
  let activeCat = $state<string>(
    initialFavorites.length > 0 ? "favorites" : initialRecent.length > 0 ? "recent" : GROUPS[0].id,
  );

  function toggleFavorite(emoji: string, event?: MouseEvent) {
    event?.preventDefault();
    event?.stopPropagation();
    if (favorites.includes(emoji)) {
      favorites = favorites.filter((e) => e !== emoji);
    } else {
      favorites = [emoji, ...favorites].slice(0, FAVORITES_MAX);
    }
    try {
      localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
    } catch {
      // Ignore storage quota errors.
    }
  }

  let panel = $state<HTMLDivElement>();
  let searchInput = $state<HTMLInputElement>();
  let catsEl = $state<HTMLDivElement>();
  let pillEl = $state<HTMLDivElement>();
  let scrollEl = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;
  let pillSpring: ReturnType<typeof createPillSpring> | null = null;
  let lastPillCat: string | null = null;
  let suppressScrollUntil = 0;

  const trimmedQuery = $derived(query.trim().toLowerCase());

  const hasFavorites = $derived(favorites.length > 0);
  const hasRecent = $derived(recent.length > 0);
  const categories = $derived.by(() => {
    const head: { id: string; title: string; icon: IconName }[] = [];
    if (hasFavorites) {
      head.push({ id: "favorites", title: "Избранные", icon: "star" });
    }
    if (hasRecent) {
      head.push({ id: "recent", title: "Недавние", icon: "clock" });
    }
    return [...head, ...GROUPS];
  });

  const filteredGroups = $derived.by(() => {
    if (!trimmedQuery) return PARSED_GROUPS;
    const results: { id: string; title: string; emojis: string[] }[] = [];
    for (const g of PARSED_GROUPS) {
      if (g.title.toLowerCase().includes(trimmedQuery)) {
        results.push(g);
        continue;
      }
      const emojis = g.emojis.filter((emoji) => {
        if (emoji.includes(trimmedQuery)) return true;
        return (KEYWORDS[emoji] ?? "").includes(trimmedQuery);
      });
      if (emojis.length > 0) results.push({ id: g.id, title: g.title, emojis });
    }
    return results;
  });

  const favoriteSet = $derived(new Set(favorites));
  let mountedGroupCount = $state(1);
  const allGroupsMounted = $derived(mountedGroupCount >= PARSED_GROUPS.length);
  const visibleGroups = $derived(
    allGroupsMounted || trimmedQuery.length > 0 ? filteredGroups : filteredGroups.slice(0, mountedGroupCount),
  );

  // Only the old and new focus targets need a tabIndex update. Rebuild the
  // keyboard order lazily after a structural change, never on each arrow.
  let buttonCache: HTMLButtonElement[] | null = null;
  let headingOffsetsCache: { id: string; top: number }[] | null = null;
  let activeEmojiKey: string | null = null;
  let activeEmojiEl: HTMLButtonElement | null = null;
  let scrollGroupRaf = 0;

  $effect(() => {
    void trimmedQuery;
    activeEmojiKey = null;
  });

  $effect(() => {
    void visibleGroups;
    void favorites;
    void recent;
    void trimmedQuery;
    buttonCache = null;
    headingOffsetsCache = null;
    if (activeEmojiKey && activeEmojiEl?.isConnected && scrollEl?.contains(activeEmojiEl)) return;
    const restored = scrollEl && activeEmojiKey && emojiButtons().find((b) => b.dataset.emojiKey === activeEmojiKey);
    const first = restored || scrollEl?.querySelector<HTMLButtonElement>(".grid button[data-emoji]");
    if (activeEmojiEl && activeEmojiEl !== first) activeEmojiEl.tabIndex = -1;
    activeEmojiEl = first ?? null;
    if (first) first.tabIndex = 0;
  });

  $effect(() => {
    if (!categories.some((c) => c.id === activeCat)) {
      activeCat = categories[0]?.id ?? GROUPS[0].id;
    }
  });

  function emojiButtons(): HTMLButtonElement[] {
    return buttonCache ??= scrollEl ? [...scrollEl.querySelectorAll<HTMLButtonElement>(".grid button[data-emoji]")] : [];
  }

  function makeCurrent(target: HTMLButtonElement) {
    if (activeEmojiEl && activeEmojiEl !== target && activeEmojiEl.isConnected) {
      activeEmojiEl.tabIndex = -1;
    }
    const key = target.dataset.emojiKey ?? null;
    if (key) activeEmojiKey = key;
    target.tabIndex = 0;
    activeEmojiEl = target;
  }

  function emojiButtonFromEvent(event: Event): HTMLButtonElement | null {
    return (event.target as Element | null)?.closest<HTMLButtonElement>("button[data-emoji]") ?? null;
  }

  function handleGridClick(event: MouseEvent) {
    const btn = emojiButtonFromEvent(event);
    const emoji = btn?.dataset.emoji;
    if (emoji) pick(emoji);
  }

  function handleGridContextMenu(event: MouseEvent) {
    const btn = emojiButtonFromEvent(event);
    const emoji = btn?.dataset.emoji;
    if (emoji) toggleFavorite(emoji, event);
  }

  function handleGridFocusIn(event: FocusEvent) {
    const btn = emojiButtonFromEvent(event);
    if (btn) makeCurrent(btn);
  }

  // Sliding pill spring along the horizontal category bar.
  $effect(() => {
    const strip = catsEl;
    const pill = pillEl;
    void categories.length;
    if (!strip || !pill) {
      pillSpring = null;
      lastPillCat = null;
      return;
    }
    const spring = createPillSpring(strip, pill, "x");
    pillSpring = spring;
    lastPillCat = untrack(() => activeCat);

    const syncImmediate = () => {
      spring.sync(strip.querySelector<HTMLElement>('[role="tab"].on'), true);
    };

    let roRaf = 0;
    const scheduleSync = () => {
      if (roRaf) return;
      roRaf = requestAnimationFrame(() => {
        roRaf = 0;
        syncImmediate();
      });
    };

    syncImmediate();

    const observer = new ResizeObserver(scheduleSync);
    observer.observe(strip);
    for (const tab of strip.querySelectorAll<HTMLElement>('[role="tab"]')) observer.observe(tab);
    strip.addEventListener("scroll", scheduleSync, { passive: true });

    return () => {
      if (roRaf) cancelAnimationFrame(roRaf);
      strip.removeEventListener("scroll", scheduleSync);
      observer.disconnect();
      spring.destroy();
      if (pillSpring === spring) pillSpring = null;
    };
  });

  $effect(() => {
    const currentCat = activeCat;
    void categories;
    const strip = catsEl;
    const spring = pillSpring;
    if (!strip || !spring) return;
    const immediate = lastPillCat === null || lastPillCat === currentCat;
    lastPillCat = currentCat;
    spring.sync(strip.querySelector<HTMLElement>('[role="tab"].on'), immediate);
  });

  onMount(() => {
    playerPoolSlot = slot;
    playerPool = acquirePanelPlayerPool(slot ?? "default");
    queuePanelPlayerSync();
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (searchInput) {
      searchInput.focus({ preventScroll: true });
    } else {
      const first = panel?.querySelector<HTMLButtonElement>(".grid button[data-emoji]");
      if (first) {
        makeCurrent(first);
        first.focus({ preventScroll: true });
      } else {
        panel?.focus({ preventScroll: true });
      }
    }
    let mountRestRaf = 0;
    const mountNextBatch = () => {
      if (pickerDestroyed || mountedGroupCount >= PARSED_GROUPS.length) return;
      mountedGroupCount = Math.min(PARSED_GROUPS.length, mountedGroupCount + 2);
      if (mountedGroupCount < PARSED_GROUPS.length) {
        mountRestRaf = requestAnimationFrame(mountNextBatch);
      }
    };
    mountRestRaf = requestAnimationFrame(mountNextBatch);
    return () => {
      pickerDestroyed = true;
      setLoadSeq += 1;
      clearMediaCache();
      for (const cleanup of playerCleanup.values()) cleanup();
      playerCleanup.clear();
      playerNodes.clear();
      if (playerPool) releasePanelPlayerPool(playerPool);
      playerPool = null;
      cancelAnimationFrame(mountRestRaf);
      if (scrollGroupRaf) cancelAnimationFrame(scrollGroupRaf);
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function isStopAvailable(el: HTMLElement | null | undefined): el is HTMLElement {
    if (!el || (el as HTMLButtonElement).disabled || el.closest("[hidden], [inert]")) return false;
    return el.style.display !== "none" && el.style.visibility !== "hidden";
  }

  function visiblePanelControls(selector: string): HTMLElement[] {
    if (!panel) return [];
    return Array.from(panel.querySelectorAll<HTMLElement>(selector)).filter(isStopAvailable);
  }

  function tabStops(): HTMLElement[] {
    if (!panel) return [];
    const stops: HTMLElement[] = [];
    if (pickerTab === "emoji") {
      if (isStopAvailable(searchInput)) stops.push(searchInput);
      const pinBtn = panel.querySelector<HTMLButtonElement>("button.emoji-pin-btn");
      if (isStopAvailable(pinBtn)) stops.push(pinBtn);
    }
    stops.push(...visiblePanelControls(".picker-mode-bar button[role='tab']:not(:disabled)"));
    if (pickerTab === "emoji") {
      const activeTab = catsEl?.querySelector<HTMLButtonElement>('button[role="tab"][tabindex="0"]:not(:disabled)');
      if (isStopAvailable(activeTab)) stops.push(activeTab);
      if (isStopAvailable(activeEmojiEl)) stops.push(activeEmojiEl);
    } else if (pickerTab === "stickers") {
      stops.push(...visiblePanelControls(".sticker-packs button.sticker-pack-pill"));
      stops.push(...visiblePanelControls(".sticker-grid button.sticker-cell"));
      stops.push(...visiblePanelControls(".picker-more-btn"));
    } else if (pickerTab === "gifs") {
      stops.push(...visiblePanelControls(".gif-grid button.gif-cell"));
      stops.push(...visiblePanelControls(".picker-more-btn"));
    }
    return stops;
  }

  function trapTab(event: KeyboardEvent) {
    if (!panel) return;
    const stops = tabStops();
    if (stops.length === 0) {
      event.preventDefault();
      panel.focus();
      return;
    }
    event.preventDefault();
    const active = document.activeElement as HTMLElement | null;
    const idx = active ? stops.indexOf(active) : -1;
    if (idx === -1) {
      (event.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
      return;
    }
    const next = (idx + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
    stops[next].focus();
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || (event.key === "Escape" && event.repeat)) return;
    if (event.key !== "Escape" && event.key !== "Tab") return;
    if (overlayAboveDrawerOpen(panel ?? undefined)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (pickerTab === "emoji" && query) {
        query = "";
        searchInput?.focus({ preventScroll: true });
        return;
      }
      closePicker();
    } else if (event.key === "Tab") {
      trapTab(event);
    }
  }

  let categorySelectSeq = 0;

  async function selectCategory(catId: string) {
    const seq = ++categorySelectSeq;
    activeCat = catId;
    suppressScrollUntil = performance.now() + 240;
    if (query) {
      query = "";
      await tick();
    }
    if (!allGroupsMounted) {
      mountedGroupCount = PARSED_GROUPS.length;
      await tick();
    }
    if (pickerDestroyed || seq !== categorySelectSeq || activeCat !== catId) return;
    const target = scrollEl?.querySelector<HTMLElement>(`[data-group="${catId}"]`);
    target?.scrollIntoView({ block: "start" });
    const firstInGroup = target
      ?.closest(".emoji-group-block")
      ?.querySelector<HTMLButtonElement>(".grid button[data-emoji]");
    if (firstInGroup) {
      makeCurrent(firstInGroup);
    }
  }

  function getHeadingOffsets(): { id: string; top: number }[] {
    if (headingOffsetsCache) return headingOffsetsCache;
    if (!scrollEl) return [];
    const baseTop = scrollEl.getBoundingClientRect().top - scrollEl.scrollTop;
    headingOffsetsCache = [...scrollEl.querySelectorAll<HTMLElement>("[data-group]")]
      .map((el) => ({
        id: el.dataset.group ?? "",
        top: el.getBoundingClientRect().top - baseTop,
      }))
      .filter((entry) => entry.id.length > 0);
    return headingOffsetsCache;
  }

  function onScrollGroups() {
    if (!scrollEl || trimmedQuery) return;
    if (performance.now() < suppressScrollUntil) return;
    if (scrollGroupRaf) return;
    scrollGroupRaf = requestAnimationFrame(() => {
      scrollGroupRaf = 0;
      if (!scrollEl || trimmedQuery) return;
      if (performance.now() < suppressScrollUntil) return;
      const headings = getHeadingOffsets();
      if (headings.length === 0) return;
      const top = scrollEl.scrollTop;
      if (top + scrollEl.clientHeight >= scrollEl.scrollHeight - 4) {
        const currentHeading = headings.find((h) => h.id === activeCat);
        if (currentHeading && currentHeading.top >= top - 4) return;
      }
      let current = headings[0].id;
      for (const heading of headings) {
        if (heading.top <= top + 12) {
          current = heading.id;
        } else {
          break;
        }
      }
      if (current && current !== activeCat) activeCat = current;
    });
  }

  function navigate(event: KeyboardEvent) {
    const target = event.target as HTMLElement | null;
    if (target === searchInput) {
      if (event.key === "ArrowDown") {
        const current = activeEmojiEl ?? emojiButtons()[0];
        if (current) {
          event.preventDefault();
          event.stopPropagation();
          makeCurrent(current);
          current.focus();
        }
      }
      return;
    }

    const tabBar = target?.closest(".picker-mode-bar, .emoji-cats");
    if (tabBar) {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      const tabs = [...tabBar.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not(:disabled)')].filter(isStopAvailable);
      if (tabs.length === 0) return;
      const idx = Math.max(0, tabs.indexOf(target as HTMLButtonElement));
      let next = idx;
      if (event.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
      else if (event.key === "ArrowRight") next = (idx + 1) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      event.preventDefault();
      event.stopPropagation();
      tabs[next].click();
      tabs[next].focus();
      return;
    }

    const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const buttons = emojiButtons();
    if (buttons.length === 0) return;
    const active = document.activeElement as HTMLButtonElement;
    const at = Math.max(0, buttons.indexOf(active));
    const gridEl = event.key === "ArrowUp" || event.key === "ArrowDown" ? active?.closest<HTMLElement>(".grid") : null;
    const rawCols = gridEl ? getComputedStyle(gridEl).gridTemplateColumns.trim() : "";
    const parsedCols = rawCols && rawCols !== "none" ? rawCols.split(/\s+/).length : 0;
    const cols = parsedCols > 0 ? parsedCols : 8;
    let next = at;
    switch (event.key) {
      case "ArrowLeft":
        next = Math.max(0, at - 1);
        break;
      case "ArrowRight":
        next = Math.min(buttons.length - 1, at + 1);
        break;
      case "ArrowUp":
        next = Math.max(0, at - cols);
        break;
      case "ArrowDown":
        next = Math.min(buttons.length - 1, at + cols);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = buttons.length - 1;
        break;
    }
    event.preventDefault();
    event.stopPropagation();
    makeCurrent(buttons[next]);
    buttons[next].focus();
  }

  function pick(emoji: string) {
    recent = [emoji, ...recent.filter((e) => e !== emoji)].slice(0, RECENT_MAX);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
    } catch {
      // Not remembered; fine.
    }
    onpick(emoji);
    // The panel is modal: after a pick both the composer focus and Tab must
    // return to the chat, not stay trapped in the grid unless pinned open.
    if (!settings.emojiKeepOpen) closePicker();
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="emoji-backdrop" onclick={closePicker} role="presentation"></div>
<div
  class="emoji-panel glass-panel-static"
  role="dialog"
  aria-modal="true"
  aria-label="Эмодзи"
  tabindex="-1"
  bind:this={panel}
  onkeydown={navigate}
>
  <div class="emoji-head">
    {#if pickerTab === "emoji"}
      <div class="emoji-search-row">
        <input
          class="emoji-search"
          type="search"
          placeholder="Поиск эмодзи"
          aria-label="Поиск эмодзи"
          bind:value={query}
          bind:this={searchInput}
        />
        <button
          type="button"
          class="emoji-pin-btn"
          class:on={settings.emojiKeepOpen}
          aria-pressed={settings.emojiKeepOpen}
          aria-label="Не закрывать панель после выбора эмодзи"
          title="Не закрывать панель после выбора эмодзи"
          onclick={() => {
            settings.emojiKeepOpen = !settings.emojiKeepOpen;
            saveSettings();
          }}
        >
          <Icon name="pin" size={16} />
        </button>
      </div>
    {/if}
    {#if hasMediaTabs}
      <div class="picker-mode-bar" class:solo={pickerTab !== "emoji"} role="tablist" aria-label="Режим панели">
        <button
          type="button"
          role="tab"
          id="emoji-picker-tab-emoji"
          aria-controls="emoji-picker-mode-panel"
          aria-selected={pickerTab === "emoji"}
          tabindex={pickerTab === "emoji" ? 0 : -1}
          class:on={pickerTab === "emoji"}
          onclick={() => (pickerTab = "emoji")}
        >
          Эмодзи
        </button>
        {#if onpicksticker}
          <button
            type="button"
            role="tab"
            id="emoji-picker-tab-stickers"
            aria-controls="emoji-picker-mode-panel"
            aria-selected={pickerTab === "stickers"}
            tabindex={pickerTab === "stickers" ? 0 : -1}
            class:on={pickerTab === "stickers"}
            onclick={() => void openStickersTab()}
          >
            <Icon name="sticker" size={15} />
            Стикеры
          </button>
        {/if}
        {#if onpickgif}
          <button
            type="button"
            role="tab"
            id="emoji-picker-tab-gifs"
            aria-controls="emoji-picker-mode-panel"
            aria-selected={pickerTab === "gifs"}
            tabindex={pickerTab === "gifs" ? 0 : -1}
            class:on={pickerTab === "gifs"}
            onclick={() => void openGifsTab()}
          >
            GIF
          </button>
        {/if}
      </div>
    {/if}
    {#if pickerTab === "emoji"}
      <div
        class="emoji-cats"
        role="tablist"
        aria-label="Категории эмодзи"
        bind:this={catsEl}
      >
      <div class="cats-pill" bind:this={pillEl} aria-hidden="true"></div>
      {#each categories as cat (cat.id)}
        <button
          type="button"
          role="tab"
          aria-selected={activeCat === cat.id}
          aria-label={cat.title}
          title={cat.title}
          class:on={activeCat === cat.id}
          tabindex={activeCat === cat.id ? 0 : -1}
          onclick={() => selectCategory(cat.id)}
        >
          <Icon name={cat.icon} size={16} tone="solid" />
        </button>
      {/each}
    </div>
    {/if}
  </div>

  <div
    id="emoji-picker-mode-panel"
    class="picker-mode-panel"
    role={hasMediaTabs ? "tabpanel" : undefined}
    aria-labelledby={hasMediaTabs ? `emoji-picker-tab-${pickerTab}` : undefined}
  >
  {#if pickerTab === "stickers"}
    <div class="sticker-packs">
      {#each stickerSets as set (set.id)}
        <button
          type="button"
          class="sticker-pack-pill"
          class:on={activeSetId === set.id}
          title={`${set.title} (${set.count})`}
          onclick={() => void selectStickerSet(set)}
        >
          <span class="pack-title">{set.title}</span>
          {#if set.count > 0}<span class="pack-count">{set.count}</span>{/if}
        </button>
      {/each}
    </div>
    <div class="emoji-scroll" onscroll={(event) => handleMediaScroll("stickers", event)}>
      {#if stickerLoading && stickerItems.length === 0}
        <div class="sticker-grid" aria-busy="true" aria-label="Загрузка стикеров">
          {#each Array(12) as _, i (i)}
            <div class="sticker-cell loading" aria-hidden="true"></div>
          {/each}
        </div>
      {:else if stickerError}
        <p class="empty">{stickerError}</p>
      {:else if stickerItems.length === 0}
        <p class="empty">Нет сохранённых стикерпаков</p>
      {:else}
        <div class="sticker-grid">
          {#each visibleMedia as st (st.docId)}
            {@const thumb = thumbMap.get(st.docId)}
            <button
              type="button"
              class="sticker-cell"
              data-panel-player-id={`sticker:${st.docId}`}
              data-panel-animated={Boolean(st.animated || st.video)}
              class:loading={!thumb}
              title={st.alt || "Отправить стикер"}
              onclick={() => pickSticker(st.docId)}
            >
              {#if thumb}
                <img
                  class="picker-thumb"
                  src={thumb}
                  data-panel-original-src={thumb}
                  alt={st.alt || "Стикер"}
                  loading="lazy"
                  decoding="async"
                  onload={(event) => capturePickerThumb(`sticker:${st.docId}`, event.currentTarget as HTMLImageElement)}
                />
              {:else}
                <span class="sticker-fallback">{st.alt || "✨"}</span>
              {/if}
              {#if st.animated || st.video}
                <span class="sticker-motion-dot" aria-hidden="true"></span>
              {/if}
            </button>
          {/each}
        </div>
        {#if stickerLimit < stickerItems.length}
          <button type="button" class="picker-more-btn" onclick={loadMoreStickers}>
            Показать ещё ({stickerItems.length - stickerLimit})
          </button>
        {/if}
      {/if}
    </div>
  {:else if pickerTab === "gifs"}
    <div class="emoji-scroll" onscroll={(event) => handleMediaScroll("gifs", event)}>
      {#if gifsLoading && savedGifs.length === 0}
        <div class="gif-grid" aria-busy="true" aria-label="Загрузка GIF">
          {#each Array(6) as _, i (i)}
            <div class="gif-cell loading" aria-hidden="true"></div>
          {/each}
        </div>
      {:else if gifsError}
        <p class="empty">{gifsError}</p>
      {:else if savedGifs.length === 0}
        <p class="empty">Нет сохранённых GIF</p>
      {:else}
        <div class="gif-grid">
          {#each visibleMedia as gif, gifIndex (gif.docId)}
            {@const thumb = thumbMap.get(gif.docId)}
            {@const gifLabel = gifAccessibleLabel(gif, gifIndex, savedGifs.length)}
            <button
              type="button"
              class="gif-cell"
              data-panel-player-id={`gif:${gif.docId}`}
              data-panel-animated="true"
              class:loading={!thumb}
              aria-label={gifLabel}
              title={gifLabel}
              onclick={() => pickGif(gif.docId)}
            >
              {#if thumb}
                <img
                  class="picker-thumb"
                  src={thumb}
                  data-panel-original-src={thumb}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  onload={(event) => capturePickerThumb(`gif:${gif.docId}`, event.currentTarget as HTMLImageElement)}
                />
              {:else}
                <span class="gif-badge" aria-hidden="true">GIF</span>
              {/if}
            </button>
          {/each}
        </div>
        {#if gifLimit < savedGifs.length}
          <button type="button" class="picker-more-btn" onclick={loadMoreGifs}>
            Показать ещё ({savedGifs.length - gifLimit})
          </button>
        {/if}
      {/if}
    </div>
  {:else}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    class="emoji-scroll"
    bind:this={scrollEl}
    onscroll={onScrollGroups}
    onclick={handleGridClick}
    oncontextmenu={handleGridContextMenu}
    onfocusin={handleGridFocusIn}
  >
    {#if !trimmedQuery && favorites.length > 0}
      <div class="emoji-group-block">
        <p class="group" data-group="favorites">Избранные</p>
        <div class="grid">
          {#each favorites as emoji (emoji)}
            {@const key = `favorites:${emoji}`}
            <button
              data-emoji={emoji}
              data-emoji-key={key}
              class="fav-emoji"
              aria-label={emojiAriaLabel(emoji)}
              title={`Вставить ${emoji} (ПКМ — убрать из избранного)`}
              tabindex="-1"
            >{emoji}</button>
          {/each}
        </div>
      </div>
    {/if}
    {#if !trimmedQuery && recent.length > 0}
      <div class="emoji-group-block">
        <p class="group" data-group="recent">Недавние</p>
        <div class="grid">
          {#each recent as emoji (emoji)}
            {@const key = `recent:${emoji}`}
            <button
              data-emoji={emoji}
              data-emoji-key={key}
              class:fav-emoji={favoriteSet.has(emoji)}
              aria-label={emojiAriaLabel(emoji)}
              title={`Вставить ${emoji} (ПКМ — ★ избранное)`}
              tabindex="-1"
            >{emoji}</button>
          {/each}
        </div>
      </div>
    {/if}
    {#each visibleGroups as group (group.id)}
      <div class="emoji-group-block">
        <p class="group" data-group={group.id}>{group.title}</p>
        <div class="grid">
          {#each group.emojis as emoji, index (index)}
            {@const key = `${group.id}:${index}`}
            <button
              data-emoji={emoji}
              data-emoji-key={key}
              class:fav-emoji={favoriteSet.has(emoji)}
              aria-label={emojiAriaLabel(emoji)}
              title={`Вставить ${emoji} (ПКМ — ★ избранное)`}
              tabindex="-1"
            >{emoji}</button>
          {/each}
        </div>
      </div>
    {:else}
      <p class="empty">Ничего не найдено</p>
    {/each}
  </div>
  {/if}
  </div>
</div>

<style>
  .emoji-backdrop {
    position: fixed;
    inset: 0;
    z-index: calc(var(--z-picker, 35) - 1);
  }

  .emoji-panel {
    position: absolute;
    bottom: calc(var(--chat-bottom-inset, 68px) + 8px);
    left: max(12px, calc((100% - 820px) / 2 + 16px));
    z-index: var(--z-picker, 35);
    width: min(372px, calc(100% - 24px));
    max-height: min(376px, max(0px, calc(100dvh - var(--chat-bottom-inset, 68px) - 24px)));
    display: flex;
    flex-direction: column;
    padding: 8px;
    overflow: hidden;
    border-radius: var(--radius-card, 22px);
    animation: emoji-pop 170ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes emoji-pop {
    from {
      opacity: 0;
      transform: translateY(6px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .emoji-head {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--contour-edge);
  }

  .emoji-search-row {
    flex: 1 0 100%;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .emoji-search {
    flex: 1;
    min-width: 0;
    min-height: 30px;
    height: auto;
    padding: 4px 12px;
    border-radius: var(--radius-pill, 9999px);
    border: 1px solid var(--border);
    background: var(--bg-input);
    box-shadow: none;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.25;
  }

  .emoji-pin-btn {
    display: grid;
    place-items: center;
    padding: 0;
    color: var(--text);
    flex: none;
    width: 30px;
    height: 30px;
    border: 0;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text) 8%, transparent);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    opacity: 0.65;
  }

  .emoji-pin-btn.on {
    opacity: 1;
    background: color-mix(in srgb, var(--accent) 26%, transparent);
  }

  .emoji-search:focus {
    border-color: var(--accent);
  }

  .emoji-cats {
    position: relative;
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    overflow-x: auto;
    overscroll-behavior: contain;
    scrollbar-width: none;
  }

  .emoji-cats::-webkit-scrollbar {
    display: none;
  }

  .cats-pill {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 0;
    pointer-events: none;
    opacity: 0;
    border-radius: var(--radius-pill, 9999px);
    background: color-mix(in srgb, var(--accent) 20%, rgb(18 23 34 / 72%));
    border: 1px solid color-mix(in srgb, var(--accent) 44%, var(--contour-edge));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
  }

  :global(:where(:root[data-theme="light"])) .emoji-search {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .cats-pill {
    background: color-mix(in srgb, var(--accent) 16%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 42%, rgb(15 23 42 / 16%));
    box-shadow: 0 1px 2px rgb(15 23 42 / 6%);
  }

  .emoji-cats button[role="tab"] {
    position: relative;
    z-index: 1;
    flex: 1 0 auto;
    min-width: 32px;
    min-height: 30px;
    height: auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 2px 6px;
    border: none;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
  }

  .emoji-cats button[role="tab"]:hover:not(.on) {
    color: var(--text);
  }

  .emoji-cats button[role="tab"].on {
    color: var(--accent);
  }

  .emoji-cats button[role="tab"]:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .emoji-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 2px 0 4px;
  }

  .picker-mode-panel {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .group {
    margin: 8px 4px;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .empty {
    margin: 24px 8px;
    text-align: center;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .emoji-group-block {
    content-visibility: auto;
    contain: layout style paint;
    contain-intrinsic-size: auto 180px;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(
      auto-fill,
      minmax(min(max(36px, calc(31px * var(--text-scale, var(--scale, 1)))), 100%), 1fr)
    );
    contain: layout style;
  }

  .grid button {
    height: max(36px, calc(31px * var(--text-scale, var(--scale, 1))));
    padding: 0;
    border: none;
    border-radius: 10px;
    background: transparent;
    font-size: calc(22px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    transition: transform 130ms cubic-bezier(0.22, 1, 0.36, 1), background-color 120ms ease;
  }

  .grid button:hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
    transform: scale(1.12);
  }

  .grid button:active {
    transform: scale(0.95);
  }

  .grid button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .grid button.fav-emoji {
    box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--accent) 55%, transparent);
  }

  .picker-mode-bar button:focus-visible,
  .sticker-pack-pill:focus-visible,
  .sticker-cell:focus-visible,
  .gif-cell:focus-visible,
  .picker-more-btn:focus-visible,
  .emoji-pin-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .picker-mode-bar {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: var(--radius-pill, 9999px);
    overflow-x: auto;
    overscroll-behavior: contain;
    scrollbar-width: none;
    background: color-mix(in srgb, var(--bg-input) 78%, transparent);
  }

  .picker-mode-bar::-webkit-scrollbar {
    display: none;
  }

  .picker-mode-bar button {
    flex: 0 0 auto;
    min-height: 30px;
    padding: 3px 6px;
    border: none;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
    font-size: var(--fs-xs);
    font-weight: 600;
    line-height: 1.2;
    white-space: nowrap;
    cursor: pointer;
  }

  .picker-mode-bar button.on {
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    color: var(--text);
  }

  .picker-mode-bar.solo {
    flex: 1 1 100%;
    max-width: none;
  }

  .picker-mode-bar.solo button {
    flex: 1 1 auto;
  }

  .picker-mode-bar + .emoji-cats {
    flex-basis: 100%;
    justify-content: safe center;
  }

  .picker-mode-bar:has(+ .emoji-cats) {
    flex-basis: 100%;
  }

  .picker-mode-bar:has(+ .emoji-cats) button {
    flex: 1 1 auto;
  }

  .sticker-packs {
    display: flex;
    gap: 4px;
    padding: 6px 0 4px;
    overflow-x: auto;
    scrollbar-width: none;
    flex: none;
  }

  .sticker-packs::-webkit-scrollbar {
    display: none;
  }

  .sticker-pack-pill {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 136px;
    padding: 4px 10px;
    border: none;
    border-radius: 999px;
    background: color-mix(in srgb, var(--bg-input) 75%, transparent);
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease;
  }

  .pack-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pack-count {
    flex: none;
    font-size: 10px;
    opacity: 0.65;
    font-variant-numeric: tabular-nums;
  }

  .sticker-pack-pill.on {
    background: color-mix(in srgb, var(--accent) 24%, transparent);
    color: var(--text);
  }

  .sticker-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(68px, 100%), 1fr));
    gap: 6px;
    padding: 4px 0;
  }

  .sticker-cell {
    position: relative;
    aspect-ratio: 1;
    padding: 5px;
    border: none;
    border-radius: 12px;
    background: transparent;
    display: grid;
    place-items: center;
    font-size: calc(24px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    content-visibility: auto;
    contain: layout style paint;
    transition: transform 140ms cubic-bezier(0.22, 1, 0.36, 1), background-color 120ms ease;
  }

  .sticker-cell.loading {
    background: color-mix(in srgb, var(--text) 7%, var(--bg-input));
    animation: picker-pulse 1.25s ease-in-out infinite;
  }

  .sticker-fallback {
    opacity: 0.72;
  }

  .sticker-motion-dot {
    position: absolute;
    right: 5px;
    bottom: 5px;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: color-mix(in srgb, var(--accent) 82%, #fff);
    opacity: 0.75;
    pointer-events: none;
  }

  .sticker-cell:hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
    transform: scale(1.06);
  }

  .sticker-cell:active {
    transform: scale(0.96);
  }

  .sticker-cell img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  .gif-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(110px, 100%), 1fr));
    gap: 6px;
    padding: 6px 0;
  }

  .gif-cell {
    position: relative;
    aspect-ratio: 4 / 3;
    padding: 0;
    border: none;
    border-radius: 12px;
    overflow: hidden;
    background: color-mix(in srgb, var(--bg-input) 78%, transparent);
    display: grid;
    place-items: center;
    cursor: pointer;
    content-visibility: auto;
    contain: layout style paint;
    transition: transform 140ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 140ms ease;
  }

  .gif-cell.loading {
    animation: picker-pulse 1.25s ease-in-out infinite;
  }

  .gif-cell:hover {
    transform: scale(1.03);
    box-shadow: 0 4px 14px rgb(0 0 0 / 22%);
  }

  .gif-cell:active {
    transform: scale(0.98);
  }

  .gif-cell img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .picker-thumb {
    animation: picker-thumb-in 140ms ease-out both;
  }

  @keyframes picker-thumb-in {
    from {
      opacity: 0;
      transform: scale(0.96);
    }
    to {
      opacity: 1;
      transform: scale(1);
    }
  }

  @keyframes picker-pulse {
    0%, 100% {
      opacity: 0.48;
    }
    50% {
      opacity: 0.85;
    }
  }

  .gif-badge {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    letter-spacing: 0.04em;
    color: var(--text-dim);
  }

  .picker-more-btn {
    width: 100%;
    margin: 4px 0 8px;
    padding: 7px 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: color-mix(in srgb, var(--bg-input) 72%, transparent);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
  }

  .picker-more-btn:hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
  }

  :global(:root:is([data-eco="true"], [data-bg-idle="true"], [data-hq="false"], [data-reduced-motion="true"])) :is(.emoji-panel, .sticker-cell.loading, .gif-cell.loading, .picker-thumb) {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) :is(.grid button, .emoji-cats button[role="tab"], .sticker-cell, .gif-cell, .sticker-pack-pill) {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .emoji-panel,
    .sticker-cell.loading,
    .gif-cell.loading,
    .picker-thumb,
    .grid button,
    .emoji-cats button[role="tab"],
    .sticker-cell,
    .gif-cell,
    .sticker-pack-pill {
      animation: none;
      transition: none;
    }

    .emoji-scroll,
    .emoji-cats {
      scroll-behavior: auto;
    }
  }
</style>

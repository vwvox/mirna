// Pinyin split into syllables with their tones, so each can take its tone's
// colour (as on the Mac's sheet). The Mac writes the pinyin with tone marks,
// words run together ("miàntiáo hé jiǎozi"). Pure, for node's test runner.

export type Tone = 1 | 2 | 3 | 4 | 5;

export type PinyinRun = {
  text: string;
  /** The syllable's tone (5 is the neutral tone); null for spaces and marks. */
  tone: Tone | null;
};

// Every syllable pinyin-pro writes (its dictionary, without tones), less the
// interjections m, n, ng and hng, which would split real words wrongly.
const SYLLABLES = new Set(
  (
    "a ai an ang ao ba bai ban bang bao bei ben beng bi bian biao bie bin bing bo bu " +
    "ca cai can cang cao ce cen ceng cha chai chan chang chao che chen cheng chi chong " +
    "chou chu chua chuai chuan chuang chui chun chuo ci cong cou cu cuan cui cun cuo da " +
    "dai dan dang dao de dei den deng di dia dian diao die ding diu dong dou du duan dui " +
    "dun duo e ei en eng er fa fan fang fei fen feng fo fou fu ga gai gan gang gao ge gei " +
    "gen geng gong gou gu gua guai guan guang gui gun guo ha hai han hang hao he hei hen " +
    "heng hong hou hu hua huai huan huang hui hun huo ji jia jian jiang jiao jie jin jing " +
    "jiong jiu ju juan jue jun ka kai kan kang kao ke kei ken keng kong kou ku kua kuai " +
    "kuan kuang kui kun kuo la lai lan lang lao le lei leng li lia lian liang liao lie lin " +
    "ling liu lo long lou lu luan lun luo lü lüe ma mai man mang mao me mei men meng mi " +
    "mian miao mie min ming miu mo mou mu na nai nan nang nao ne nei nen neng ni nian " +
    "niang niao nie nin ning niu nong nou nu nuan nuo nü nüe o ou pa pai pan pang pao pei " +
    "pen peng pi pian piao pie pin ping po pou pu qi qia qian qiang qiao qie qin qing " +
    "qiong qiu qu quan que qun ran rang rao re ren reng ri rong rou ru rua ruan rui run " +
    "ruo sa sai san sang sao se sen seng sha shai shan shang shao she shei shen sheng shi " +
    "shou shu shua shuai shuan shuang shui shun shuo si song sou su suan sui sun suo ta " +
    "tai tan tang tao te tei teng ti tian tiao tie ting tong tou tu tuan tui tun tuo wa " +
    "wai wan wang wei wen weng wo wu xi xia xian xiang xiao xie xin xing xiong xiu xu " +
    "xuan xue xun ya yan yang yao ye yi yin ying yo yong you yu yuan yue yun za zai zan " +
    "zang zao ze zei zen zeng zha zhai zhan zhang zhao zhe zhei zhen zheng zhi zhong zhou " +
    "zhu zhua zhuai zhuan zhuang zhui zhun zhuo zi zong zou zu zuan zui zun zuo"
  ).split(" "),
);
const LONGEST = 6;

const MARKS: Record<string, [string, Tone]> = {};
for (const [plain, marked] of [
  ["a", "āáǎà"],
  ["e", "ēéěè"],
  ["i", "īíǐì"],
  ["o", "ōóǒò"],
  ["u", "ūúǔù"],
  ["ü", "ǖǘǚǜ"],
] as const) {
  [...marked].forEach((char, index) => {
    MARKS[char] = [plain, (index + 1) as Tone];
    MARKS[char.toUpperCase()] = [plain, (index + 1) as Tone];
  });
}

// Letters pinyin is written in. Hermes's support for \p{L} varies, so the
// marked vowels are listed.
const WORD = /[A-Za-zÜüāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜĀÁǍÀĒÉĚÈĪÍǏÌŌÓǑÒŪÚǓÙǕǗǙǛ]+/g;

function plainOf(text: string) {
  return [...text]
    .map((char) => MARKS[char]?.[0] ?? char.toLowerCase())
    .join("")
    .replace(/v/g, "ü");
}

function toneOf(syllable: string): Tone {
  for (const char of syllable) {
    const mark = MARKS[char];
    if (mark) return mark[1];
  }
  // Written with numbers ("hao3"): the digit is outside the word.
  return 5;
}

/** Syllable lengths that cover the word, longest first; null when none do. */
function split(
  plain: string,
  from = 0,
  memo = new Map<number, number[] | null>(),
): number[] | null {
  if (from === plain.length) return [];
  const known = memo.get(from);
  if (known !== undefined) return known;
  let found: number[] | null = null;
  for (
    let length = Math.min(LONGEST, plain.length - from);
    length > 0;
    length -= 1
  ) {
    if (!SYLLABLES.has(plain.slice(from, from + length))) continue;
    let end = from + length;
    // Erhua: "huār" keeps its r on the syllable before.
    if (
      plain[end] === "r" &&
      !split(plain, end, memo) &&
      split(plain, end + 1, memo)
    ) {
      end += 1;
    }
    const rest = split(plain, end, memo);
    if (rest) {
      found = [end - from, ...rest];
      break;
    }
  }
  memo.set(from, found);
  return found;
}

/**
 * The pinyin in runs: each syllable with its tone, and the spaces and marks
 * between words as they were. A word that isn't pinyin keeps the tone of its
 * first marked vowel.
 */
export function pinyinRuns(pinyin: string): PinyinRun[] {
  const runs: PinyinRun[] = [];
  let last = 0;
  for (const match of pinyin.matchAll(WORD)) {
    const word = match[0];
    const at = match.index ?? 0;
    if (at > last) runs.push({ text: pinyin.slice(last, at), tone: null });
    const plain = plainOf(word);
    const lengths = plain.length === word.length ? split(plain) : null;
    if (lengths) {
      let offset = 0;
      for (const length of lengths) {
        const syllable = word.slice(offset, offset + length);
        runs.push({ text: syllable, tone: toneOf(syllable) });
        offset += length;
      }
    } else {
      runs.push({ text: word, tone: toneOf(word) });
    }
    last = at + word.length;
  }
  if (last < pinyin.length) runs.push({ text: pinyin.slice(last), tone: null });
  return runs;
}

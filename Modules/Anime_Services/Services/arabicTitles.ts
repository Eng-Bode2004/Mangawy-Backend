// Arabic (Egyptian / Spacetoon) names of well-known titles. AniList has no
// Arabic titles, so a search for "هجوم العمالقة" would find nothing; this
// maps those names to the title AniList knows. Admin translations
// (AnimeTranslation) are searched as well, so this list only needs the names
// people actually type.

/** Folds Arabic spelling variants: hamza forms of alef, ta marbuta, alef maqsura, diacritics, tatweel. */
export function foldArabic(s: string) {
  return s
    .replace(/[ً-ْٰـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const NAMES: [string[], string][] = [
  [['هجوم العمالقه', 'هجوم العمالقة', 'اتاك اون تايتن', 'اتاك اون تيتان'], 'Shingeki no Kyojin'],
  [['ون بيس', 'ون بيص'], 'ONE PIECE'],
  [['ناروتو شيبودن'], 'Naruto: Shippuuden'],
  [['ناروتو'], 'NARUTO'],
  [['بوروتو'], 'BORUTO'],
  [['قاتل الشياطين', 'ديمون سلاير', 'كيميتسو'], 'Kimetsu no Yaiba'],
  [['جوجوتسو كايسن', 'جوجتسو كايسن'], 'Jujutsu Kaisen'],
  [['المحقق كونان', 'كونان'], 'Meitantei Conan'],
  [['القناص', 'هنتر اكس هنتر', 'هنتر هنتر'], 'HUNTER×HUNTER'],
  [['دراغون بول', 'دراجون بول', 'دراغون بول زد', 'دراجون بول زد'], 'Dragon Ball'],
  [['بليتش'], 'BLEACH'],
  [['مذكره الموت', 'ديث نوت', 'دفتر الموت'], 'DEATH NOTE'],
  [['الكابتن ماجد', 'كابتن ماجد', 'كابتن تسوباسا'], 'Captain Tsubasa'],
  [['ون بنش مان', 'ون بانش مان'], 'One Punch Man'],
  [['فريرين'], 'Sousou no Frieren'],
  [['سلام دانك'], 'SLAM DUNK'],
  [['المخيم الفضائي', 'جريندايزر', 'جرندايزر', 'غرندايزر'], 'UFO Robo Grendizer'],
  [['ماي هيرو اكاديميا', 'اكاديميه الابطال', 'اكاديمية الابطال'], 'Boku no Hero Academia'],
  [['الخيميائي المعدني', 'الخيميائي', 'فول ميتال الكيميست'], 'Hagane no Renkinjutsushi'],
  [['سولو ليفلينج', 'سولو ليفلنج'], 'Ore dake Level Up na Ken'],
  [['تشينسو مان', 'منشار الرجل'], 'Chainsaw Man'],
  [['بلو لوك'], 'BLUE LOCK'],
  [['هايكيو'], 'Haikyuu!!'],
  [['طوكيو غول', 'طوكيو جول'], 'Tokyo Ghoul'],
  [['سورد ارت اونلاين', 'سورد ارت'], 'Sword Art Online'],
  [['كيمي نو نا وا', 'يور نيم'], 'Kimi no Na wa.'],
  [['المخطوفه', 'المخطوفة', 'سبيريتد اواي'], 'Sen to Chihiro no Kamikakushi'],
  [['جاري توتورو', 'توتورو'], 'Tonari no Totoro'],
  [['سباي اكس فاميلي', 'سباي فاميلي'], 'SPY×FAMILY'],
  [['كود جياس'], 'Code Geass'],
  [['ستاينز جيت'], 'Steins;Gate'],
  [['فايوليت ايفرجاردن', 'فيوليت ايفرغاردن'], 'Violet Evergarden'],
  [['سانشيرو', 'الرجل الحديدي'], 'Tetsujin 28-gou'],
  [['عدنان ولينا'], 'Mirai Shounen Conan'],
  [['ريمي', 'ريمي الصغيره'], 'Ie Naki Ko Remi'],
  [['سالي'], 'Shoukoujo Sara'],
  [['جزيره الكنز', 'جزيرة الكنز'], 'Takarajima'],
  [['ماوكلي', 'فتى الادغال'], 'Jungle Book Shounen Mowgli'],
];

const INDEX: [string, string][] = NAMES.flatMap(([names, title]) => names.map((n) => [foldArabic(n), title] as [string, string])).sort(
  (a, b) => b[0].length - a[0].length, // longest first: "ناروتو شيبودن" before "ناروتو"
);

/** The AniList title for an Arabic name, when the text is (or contains, as whole words) a known one. */
export function arabicTitleOf(text: string): string | undefined {
  const t = foldArabic(text);
  if (!/[؀-ۿ]/.test(t)) return undefined;
  const padded = ` ${t} `;
  return INDEX.find(([n]) => padded.includes(` ${n} `))?.[1];
}

// The common headings of option groups ("Размер", "Добавки") in every language a menu can have
// (#1446). A POS gives a heading in one language only, so for these Restro fills in the others
// itself (`commonHeadingFills` in option-headings.ts). Pure.
//
// A heading is found by its whole text in Bulgarian or English, never by a part of it: "Размер на
// чашата" is another heading than "Размер". One with two meanings is not on the list. Any other
// heading shows as it is written until the venue translates it.

import { foldLookalikes } from './allergen-words'
import type { Locale } from './locales'

interface CommonHeading {
  readonly text: Readonly<Record<Locale, string>>
  /** Other ways the same heading is written, in Bulgarian or English. */
  readonly also?: readonly string[]
}

type Texts = readonly [
  ...[bg: string, en: string, de: string, es: string, fr: string, it: string],
  ...[ro: string, ru: string, sr: string, el: string, tr: string],
]

const heading = (texts: Texts, ...also: string[]): CommonHeading => {
  const [bg_BG, en_US, de_DE, es_ES, fr_FR, it_IT, ro_RO, ru_RU, sr_RS, el_GR, tr_TR] = texts
  return {
    text: { bg_BG, en_US, de_DE, es_ES, fr_FR, it_IT, ro_RO, ru_RU, sr_RS, el_GR, tr_TR },
    also,
  }
}

// biome-ignore format: one heading per line pair reads as a table
export const COMMON_HEADINGS: readonly CommonHeading[] = [
  heading(['Размер', 'Size', 'Größe', 'Tamaño', 'Taille', 'Dimensione',
    'Mărime', 'Размер', 'Veličina', 'Μέγεθος', 'Boyut'], 'Размери', 'Големина', 'Sizes'),
  heading(['Размер на порцията', 'Portion size', 'Portionsgröße', 'Tamaño de la ración', 'Taille de la portion', 'Dimensione della porzione',
    'Mărimea porției', 'Размер порции', 'Veličina porcije', 'Μέγεθος μερίδας', 'Porsiyon boyutu'], 'Големина на порцията'),
  heading(['Порция', 'Portion', 'Portion', 'Ración', 'Portion', 'Porzione',
    'Porție', 'Порция', 'Porcija', 'Μερίδα', 'Porsiyon']),
  heading(['Грамаж', 'Weight', 'Gewicht', 'Peso', 'Poids', 'Peso',
    'Gramaj', 'Вес', 'Gramaža', 'Βάρος', 'Gramaj'], 'Тегло'),
  heading(['Количество', 'Quantity', 'Menge', 'Cantidad', 'Quantité', 'Quantità',
    'Cantitate', 'Количество', 'Količina', 'Ποσότητα', 'Miktar']),
  heading(['Вид', 'Type', 'Sorte', 'Tipo', 'Type', 'Tipo',
    'Tip', 'Вид', 'Vrsta', 'Είδος', 'Tür'], 'Тип'),
  heading(['Вариант', 'Variant', 'Variante', 'Variante', 'Variante', 'Variante',
    'Variantă', 'Вариант', 'Varijanta', 'Παραλλαγή', 'Çeşit']),
  heading(['Варианти', 'Variants', 'Varianten', 'Variantes', 'Variantes', 'Varianti',
    'Variante', 'Варианты', 'Varijante', 'Παραλλαγές', 'Çeşitler']),
  heading(['Избор', 'Choice', 'Auswahl', 'Elección', 'Choix', 'Scelta',
    'Alegere', 'Выбор', 'Izbor', 'Επιλογή', 'Seçim']),
  heading(['Опции', 'Options', 'Optionen', 'Opciones', 'Options', 'Opzioni',
    'Opțiuni', 'Опции', 'Opcije', 'Επιλογές', 'Seçenekler']),
  heading(['Добавки', 'Extras', 'Extras', 'Extras', 'Suppléments', 'Aggiunte',
    'Suplimente', 'Добавки', 'Dodaci', 'Έξτρα', 'Ekstralar'], 'Добавка', 'Екстри', 'Extra', 'Add-ons'),
  heading(['Топинги', 'Toppings', 'Toppings', 'Toppings', 'Garnitures', 'Topping',
    'Topping', 'Топпинги', 'Dodaci', 'Τόπινγκ', 'Ek malzemeler'], 'Топинг', 'Topping'),
  heading(['Сос', 'Sauce', 'Soße', 'Salsa', 'Sauce', 'Salsa',
    'Sos', 'Соус', 'Sos', 'Σάλτσα', 'Sos']),
  heading(['Сосове', 'Sauces', 'Soßen', 'Salsas', 'Sauces', 'Salse',
    'Sosuri', 'Соусы', 'Sosovi', 'Σάλτσες', 'Soslar']),
  heading(['Дресинг', 'Dressing', 'Dressing', 'Aderezo', 'Sauce salade', 'Condimento',
    'Dressing', 'Заправка', 'Dresing', 'Ντρέσινγκ', 'Salata sosu']),
  heading(['Хляб', 'Bread', 'Brot', 'Pan', 'Pain', 'Pane',
    'Pâine', 'Хлеб', 'Hleb', 'Ψωμί', 'Ekmek']),
  heading(['Гарнитура', 'Side dish', 'Beilage', 'Guarnición', 'Accompagnement', 'Contorno',
    'Garnitură', 'Гарнир', 'Prilog', 'Συνοδευτικό', 'Garnitür'], 'Side'),
  heading(['Гарнитури', 'Side dishes', 'Beilagen', 'Guarniciones', 'Accompagnements', 'Contorni',
    'Garnituri', 'Гарниры', 'Prilozi', 'Συνοδευτικά', 'Garnitürler'], 'Sides'),
  heading(['Зеленчуци', 'Vegetables', 'Gemüse', 'Verduras', 'Légumes', 'Verdure',
    'Legume', 'Овощи', 'Povrće', 'Λαχανικά', 'Sebzeler']),
  heading(['Месо', 'Meat', 'Fleisch', 'Carne', 'Viande', 'Carne',
    'Carne', 'Мясо', 'Meso', 'Κρέας', 'Et']),
  heading(['Сирена', 'Cheeses', 'Käse', 'Quesos', 'Fromages', 'Formaggi',
    'Brânzeturi', 'Сыры', 'Sirevi', 'Τυριά', 'Peynirler']),
  heading(['Подправки', 'Spices', 'Gewürze', 'Especias', 'Épices', 'Spezie',
    'Condimente', 'Специи', 'Začini', 'Μπαχαρικά', 'Baharatlar']),
  heading(['Степен на изпичане', 'Doneness', 'Garstufe', 'Punto de cocción', 'Cuisson', 'Cottura',
    'Grad de gătire', 'Степень прожарки', 'Stepen pečenja', 'Βαθμός ψησίματος', 'Pişirme derecesi']),
  heading(['Начин на приготвяне', 'Preparation', 'Zubereitung', 'Preparación', 'Préparation', 'Preparazione',
    'Mod de preparare', 'Способ приготовления', 'Način pripreme', 'Τρόπος παρασκευής', 'Hazırlama şekli']),
  heading(['Вкус', 'Flavour', 'Geschmack', 'Sabor', 'Goût', 'Gusto',
    'Aromă', 'Вкус', 'Ukus', 'Γεύση', 'Aroma'], 'Flavor'),
  heading(['Напитка', 'Drink', 'Getränk', 'Bebida', 'Boisson', 'Bevanda',
    'Băutură', 'Напиток', 'Piće', 'Ποτό', 'İçecek']),
  heading(['Напитки', 'Drinks', 'Getränke', 'Bebidas', 'Boissons', 'Bevande',
    'Băuturi', 'Напитки', 'Pića', 'Ποτά', 'İçecekler']),
  heading(['Безалкохолна напитка', 'Soft drink', 'Alkoholfreies Getränk', 'Bebida sin alcohol', 'Boisson sans alcool', 'Bevanda analcolica',
    'Băutură răcoritoare', 'Безалкогольный напиток', 'Bezalkoholno piće', 'Μη αλκοολούχο ποτό', 'Alkolsüz içecek'], 'Безалкохолно'),
  heading(['Безалкохолни напитки', 'Soft drinks', 'Alkoholfreie Getränke', 'Bebidas sin alcohol', 'Boissons sans alcool', 'Bevande analcoliche',
    'Băuturi răcoritoare', 'Безалкогольные напитки', 'Bezalkoholna pića', 'Μη αλκοολούχα ποτά', 'Alkolsüz içecekler'], 'Безалкохолни'),
  heading(['Алкохол', 'Alcohol', 'Alkohol', 'Alcohol', 'Alcool', 'Alcol',
    'Alcool', 'Алкоголь', 'Alkohol', 'Αλκοόλ', 'Alkol']),
  heading(['Лед', 'Ice', 'Eiswürfel', 'Hielo', 'Glaçons', 'Ghiaccio',
    'Gheață', 'Лёд', 'Led', 'Πάγος', 'Buz']),
  heading(['Мляко', 'Milk', 'Milch', 'Leche', 'Lait', 'Latte',
    'Lapte', 'Молоко', 'Mleko', 'Γάλα', 'Süt']),
  heading(['Захар', 'Sugar', 'Zucker', 'Azúcar', 'Sucre', 'Zucchero',
    'Zahăr', 'Сахар', 'Šećer', 'Ζάχαρη', 'Şeker']),
  heading(['Температура', 'Temperature', 'Temperatur', 'Temperatura', 'Température', 'Temperatura',
    'Temperatură', 'Температура', 'Temperatura', 'Θερμοκρασία', 'Sıcaklık']),
]

/**
 * What a heading is looked up by: its words whatever their capitals, spaces and invisible marks,
 * the same in Cyrillic and in the Latin letters that look like it, and without the marks a cashier
 * ends it with ("Размер:").
 */
export const commonHeadingKey = (words: string): string =>
  foldLookalikes(words)
    .replace(/\s+/gu, ' ')
    .replace(/^[\s*.:?!-]+|[\s*.:?!-]+$/gu, '')

const BY_KEY: ReadonlyMap<string, CommonHeading> = new Map(
  COMMON_HEADINGS.flatMap((one) =>
    [one.text.bg_BG, one.text.en_US, ...(one.also ?? [])].map(
      (words) => [commonHeadingKey(words), one] as const,
    ),
  ),
)

/** Restro's words in a language for a heading on the list; undefined for any other. */
export function commonHeadingIn(words: string, locale: Locale): string | undefined {
  return BY_KEY.get(commonHeadingKey(words))?.text[locale]
}

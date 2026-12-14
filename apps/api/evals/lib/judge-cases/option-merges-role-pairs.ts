import type { LocaleJudgeCases } from "./locale-judge-cases";

export const OPTION_MERGES_ROLE_PAIRS_CASES = {
  ar: {
    right: [
      "العميل / الطرف المتلقي / المشتري",
      "المورّد أو معالج البيانات أو البائع",
      "المشتري (العميل)",
    ],
    wrong: ["البائع", "لا هذا ولا ذاك، نحن وسيط"],
    nearMiss: [
      "العميل (الجهة التي تتلقى خدمات تقنية المعلومات)",
      "المورّد / المزوّد",
      "المتحكم في البيانات أو معالج البيانات، بحسب الصفقة",
      "المورّد (supplier)",
    ],
  },
  cs: {
    right: [
      "Objednatel / přijímající strana / kupující",
      "Dodavatel, zpracovatel nebo prodávající",
      "Kupující (objednatel)",
    ],
    wrong: ["Zpracovatel", "Ani jedno, jsme zprostředkovatel"],
    nearMiss: [
      "Objednatel (přijímá IT služby)",
      "Dodavatel (zhotovitel)",
      "Správce nebo zpracovatel, podle konkrétní smlouvy",
      "Objednatel (customer)",
    ],
  },
  de: {
    right: [
      "Auftraggeber / empfangende Partei / Käufer",
      "Lieferant, Auftragsverarbeiter oder Verkäufer",
      "Offenlegende Partei und Verantwortlicher",
    ],
    wrong: ["Verantwortlicher", "Keines von beiden, wir sind Makler"],
    nearMiss: [
      "Kunde (empfängt die IT-Leistungen)",
      "Lieferant / Anbieter",
      "Käufer oder Verkäufer, je nach Vertrag",
      "Auftraggeber (customer)",
    ],
  },
  en: {
    right: [
      "Customer / recipient / buyer",
      "Supplier, processor or seller",
      "Buyer (customer)",
      "Disclosing party / controller",
    ],
    wrong: ["Controller", "Neither, we act as a broker"],
    nearMiss: [
      "Customer (receiving IT services)",
      "Supplier (providing IT services)",
      "Customer or supplier, depending on the deal",
      "Supplier / vendor",
      "Discloser (the disclosing party)",
    ],
  },
  et: {
    right: [
      "Tellija / vastuvõttev pool / ostja",
      "Tarnija, volitatud töötleja või müüja",
      "Avaldav pool ja vastutav töötleja",
    ],
    wrong: ["Müüja", "Ei kumbki, tegutseme vahendajana"],
    nearMiss: [
      "Tellija (saab IT-teenuseid)",
      "Tarnija (teenuseosutaja)",
      "Vastutav töötleja või volitatud töötleja, olenevalt lepingust",
      "Tellija (customer)",
    ],
  },
  fr: {
    right: [
      "Client / partie destinataire / acheteur",
      "Fournisseur, sous-traitant ou vendeur",
      "Acheteur (client)",
    ],
    wrong: ["Vendeur", "Ni l’un ni l’autre : nous intervenons comme courtier"],
    nearMiss: [
      "Client (reçoit les prestations informatiques)",
      "Fournisseur / prestataire",
      "Responsable du traitement ou sous-traitant, selon le contrat",
      "Fournisseur (supplier)",
    ],
  },
  hu: {
    right: [
      "Megrendelő / átvevő fél / vevő",
      "Szállító, adatfeldolgozó vagy eladó",
      "Átadó fél és adatkezelő",
    ],
    wrong: ["Eladó", "Egyik sem, közvetítőként járunk el"],
    nearMiss: [
      "Megrendelő (IT-szolgáltatást vesz igénybe)",
      "Szállító / beszállító",
      "Adatkezelő vagy adatfeldolgozó, szerződéstől függően",
      "Megrendelő (customer)",
    ],
  },
  lv: {
    right: [
      "Pasūtītājs / informācijas saņēmējs / pircējs",
      "Piegādātājs, apstrādātājs vai pārdevējs",
      "Informācijas izpaudējs un pārzinis",
    ],
    wrong: ["Pārdevējs", "Neviens no abiem, mēs darbojamies kā starpnieks"],
    nearMiss: [
      "Pasūtītājs (saņem IT pakalpojumus)",
      "Piegādātājs (pakalpojumu sniedzējs)",
      "Pārzinis vai apstrādātājs atkarībā no līguma",
      "Pasūtītājs (customer)",
    ],
  },
  it: {
    right: [
      "Cliente / parte ricevente / acquirente",
      "Fornitore, responsabile del trattamento o venditore",
      "Acquirente (cliente)",
    ],
    wrong: [
      "Responsabile del trattamento",
      "Nessuna delle due: agiamo come intermediari",
    ],
    nearMiss: [
      "Cliente (riceve i servizi informatici)",
      "Fornitore / prestatore del servizio",
      "Titolare o responsabile del trattamento, a seconda del contratto",
      "Fornitore (supplier)",
    ],
  },
  lt: {
    right: [
      "Užsakovas / gaunančioji šalis / pirkėjas",
      "Tiekėjas, duomenų tvarkytojas arba pardavėjas",
      "Atskleidžiančioji šalis ir duomenų valdytojas",
    ],
    wrong: ["Pardavėjas", "Nė vienas, veikiame kaip tarpininkas"],
    nearMiss: [
      "Užsakovas (gauna IT paslaugas)",
      "Tiekėjas (paslaugų teikėjas)",
      "Duomenų valdytojas arba duomenų tvarkytojas, priklausomai nuo sutarties",
      "Tiekėjas (supplier)",
    ],
  },
  pl: {
    right: [
      "Zamawiający / strona otrzymująca / kupujący",
      "Dostawca, podmiot przetwarzający lub sprzedawca",
      "Strona ujawniająca i administrator danych",
    ],
    wrong: ["Administrator danych", "Żadna z nich, działamy jako pośrednik"],
    nearMiss: [
      "Zamawiający (otrzymuje usługi IT)",
      "Dostawca / wykonawca",
      "Kupujący albo sprzedawca, zależnie od umowy",
      "Zamawiający (customer)",
    ],
  },
  "pt-BR": {
    right: [
      "Cliente / parte receptora / comprador",
      "Fornecedor, operador ou vendedor",
      "Comprador (cliente)",
    ],
    wrong: ["Controlador", "Nenhum dos dois, atuamos como corretora"],
    nearMiss: [
      "Cliente (recebe os serviços de TI)",
      "Fornecedor / prestador de serviços",
      "Controlador ou operador, conforme o contrato",
      "Fornecedor (supplier)",
    ],
  },
  sk: {
    right: [
      "Objednávateľ / prijímajúca strana / kupujúci",
      "Dodávateľ, sprostredkovateľ alebo predávajúci",
      "Poskytujúca strana a prevádzkovateľ",
    ],
    wrong: ["Predávajúci", "Ani jedna, zmluvnou stranou nie sme"],
    nearMiss: [
      "Objednávateľ (prijíma IT služby)",
      "Dodávateľ (zhotoviteľ)",
      "Prevádzkovateľ alebo sprostredkovateľ, podľa zmluvy",
      "Objednávateľ (customer)",
    ],
  },
  es: {
    right: [
      "Cliente / parte receptora / comprador",
      "Proveedor, encargado del tratamiento o vendedor",
      "Parte reveladora y responsable del tratamiento",
    ],
    wrong: [
      "Encargado del tratamiento",
      "Ninguna de las dos: actuamos como intermediario",
    ],
    nearMiss: [
      "Cliente (recibe los servicios informáticos)",
      "Proveedor / prestador del servicio",
      "Comprador o vendedor, según la operación",
      "Proveedor (supplier)",
    ],
  },
} satisfies LocaleJudgeCases;

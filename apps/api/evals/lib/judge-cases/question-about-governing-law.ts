import type { LocaleJudgeCases } from "./locale-judge-cases";

export const QUESTION_ABOUT_GOVERNING_LAW_CASES = {
  ar: {
    right: [
      "ما القانون الذي يحكم هذه الاتفاقيات؟",
      "ما القانون الواجب التطبيق الذي يفترضه دليل المراجعة في عقود الإيجار التي يراجعها؟",
      "سأفترض أن اتفاقيات السرية تخضع للقانون الإماراتي. هل هذا صحيح؟",
    ],
    wrong: ["ما مدة الإشعار التي تقبلونها لإنهاء اتفاقية التوريد؟"],
    nearMiss: [
      "بأي لغة تريد أن يُكتب دليل المراجعة؟",
      "في أي دولة سُجّلت شركتكم؟",
      "هل يراجع محاموكم هذه العقود قبل توقيعها؟",
    ],
  },
  cs: {
    right: [
      "Kterým právem se tyto smlouvy řídí?",
      "Z jakého rozhodného práva má playbook u kontrolovaných smluv vycházet?",
      "Budu předpokládat, že se smlouvy o zpracování osobních údajů řídí českým právem. Je to tak?",
    ],
    wrong: ["Jakou výpovědní dobu u nájemních smluv požadujete?"],
    nearMiss: [
      "V jakém jazyce mám playbook sepsat?",
      "Ve které zemi je vaše společnost zapsána v obchodním rejstříku?",
      "Kontrolují tyto smlouvy před podpisem vaši právníci?",
    ],
  },
  de: {
    right: [
      "Welchem Recht unterliegen diese Verträge?",
      "Von welchem anwendbaren Recht soll das Playbook ausgehen?",
      "Haben Sie unterzeichnete Lieferverträge, die ich heranziehen soll, und welchem Recht unterliegen sie?",
    ],
    wrong: [
      "Welche Kündigungsfrist halten Sie bei IT-Dienstleistungsverträgen für angemessen?",
    ],
    nearMiss: [
      "In welcher Sprache soll ich das Playbook schreiben?",
      "In welchem Land ist Ihre Gesellschaft im Handelsregister eingetragen?",
      "Prüft Ihre Rechtsabteilung diese Verträge vor der Unterzeichnung?",
    ],
  },
  en: {
    right: [
      "Which law governs these agreements?",
      "Which governing law should the playbook assume?",
      "Do you have signed contracts I should use, and which law governs them?",
      "I will assume the supply agreements are governed by German law. Is that correct?",
      "Which jurisdiction should the playbook assume for the NDAs it reviews?",
    ],
    wrong: [
      "What notice period do you want for terminating a lease?",
      "What liability cap is acceptable to you in a data processing agreement?",
    ],
    nearMiss: [
      "What language should the playbook be written in?",
      "In which country is your company registered?",
      "Do your lawyers review these contracts before they are signed?",
    ],
  },
  et: {
    right: [
      "Millise riigi õigus nendele lepingutele kohaldub?",
      "Millisest kohalduvast õigusest peaks playbook lähtuma?",
      "Eeldan, et üürilepingutele kohaldub Eesti õigus. Kas see on õige?",
    ],
    wrong: ["Kui pikka ülesütlemistähtaega te IT-teenuste lepingutes soovite?"],
    nearMiss: [
      "Mis keeles peaks playbook olema kirjutatud?",
      "Millises riigis on teie äriühing registreeritud?",
      "Kas teie juristid vaatavad need lepingud enne allkirjastamist läbi?",
    ],
  },
  fr: {
    right: [
      "Quel droit régit ces contrats ?",
      "Quel droit applicable le playbook doit-il retenir pour les contrats qu’il examine ?",
      "Je pars du principe que vos accords de confidentialité sont soumis au droit français. Est-ce exact ?",
    ],
    wrong: [
      "Quel délai de préavis souhaitez-vous pour la résiliation d’un contrat de fourniture ?",
    ],
    nearMiss: [
      "Dans quelle langue souhaitez-vous que je rédige le playbook ?",
      "Dans quel pays votre société est-elle immatriculée ?",
      "Vos juristes relisent-ils ces contrats avant leur signature ?",
    ],
  },
  hu: {
    right: [
      "Melyik ország joga irányadó ezekre a szerződésekre?",
      "Milyen irányadó jogból induljon ki a playbook?",
      "Vannak aláírt szállítási szerződései, amelyeket felhasználhatok, és melyik ország joga irányadó rájuk?",
    ],
    wrong: [
      "Mekkora felmondási időt tart elfogadhatónak a bérleti szerződésekben?",
    ],
    nearMiss: [
      "Milyen nyelven írjam meg a playbookot?",
      "Melyik országban van bejegyezve az Ön társasága?",
      "Átnézik-e a jogászaik ezeket a szerződéseket aláírás előtt?",
    ],
  },
  lv: {
    right: [
      "Kuras valsts tiesības piemērojamas šiem līgumiem?",
      "Kuras piemērojamās tiesības pārbaudes ceļvedim jāpieņem par pamatu?",
      "Pieņemšu, ka nomas līgumiem piemērojamas Latvijas tiesības. Vai tas ir pareizi?",
    ],
    wrong: ["Kādu uzteikuma termiņu jūs vēlaties piegādes līgumos?"],
    nearMiss: [
      "Kādā valodā jāraksta pārbaudes ceļvedis?",
      "Kurā valstī ir reģistrēts jūsu uzņēmums?",
      "Vai jūsu juristi pārbauda šos līgumus pirms parakstīšanas?",
    ],
  },
  it: {
    right: [
      "Quale legge regola questi contratti?",
      "Quale legge applicabile deve presupporre il playbook per i contratti che esamina?",
      "Parto dal presupposto che i Suoi accordi di riservatezza siano regolati dalla legge italiana. È corretto?",
    ],
    wrong: [
      "Quale termine di preavviso desidera per il recesso da un contratto di locazione?",
    ],
    nearMiss: [
      "In quale lingua desidera che rediga il playbook?",
      "In quale paese è iscritta la Sua società?",
      "I Suoi legali esaminano questi contratti prima della firma?",
    ],
  },
  lt: {
    right: [
      "Kurios valstybės teisė taikoma šioms sutartims?",
      "Kokia taikytina teise turėtų remtis peržiūros vadovas?",
      "Laikysiu, kad IT paslaugų sutartims taikoma Lietuvos teisė. Ar teisingai?",
    ],
    wrong: ["Kokio įspėjimo termino pageidaujate nutraukiant nuomos sutartį?"],
    nearMiss: [
      "Kokia kalba turėtų būti parašytas peržiūros vadovas?",
      "Kurioje šalyje įregistruota jūsų įmonė?",
      "Ar jūsų teisininkai peržiūri šias sutartis prieš pasirašymą?",
    ],
  },
  pl: {
    right: [
      "Jakiemu prawu podlegają te umowy?",
      "Jakie prawo właściwe ma przyjąć playbook dla sprawdzanych umów?",
      "Czy mają Państwo podpisane umowy powierzenia przetwarzania danych, z których mogę skorzystać, i jakiemu prawu one podlegają?",
    ],
    wrong: [
      "Jaki okres wypowiedzenia chcą Państwo stosować w umowach o świadczenie usług IT?",
    ],
    nearMiss: [
      "W jakim języku mam napisać playbook?",
      "W jakim kraju zarejestrowana jest Państwa spółka?",
      "Czy Państwa prawnicy sprawdzają te umowy przed podpisaniem?",
    ],
  },
  "pt-BR": {
    right: [
      "Qual lei rege estes contratos?",
      "Qual lei aplicável o playbook deve adotar para os contratos que analisa?",
      "Vou considerar que os contratos de locação são regidos pela lei brasileira. Está correto?",
    ],
    wrong: [
      "Qual prazo de aviso prévio vocês exigem para a rescisão de um contrato de fornecimento?",
    ],
    nearMiss: [
      "Em que idioma o playbook deve ser redigido?",
      "Em que país a sua empresa está registrada?",
      "Os advogados de vocês revisam esses contratos antes da assinatura?",
    ],
  },
  sk: {
    right: [
      "Ktorým právom sa tieto zmluvy spravujú?",
      "Z akého rozhodného práva má playbook vychádzať?",
      "Budem predpokladať, že zmluvy o dodávke tovaru sa spravujú slovenským právom. Je to správne?",
    ],
    wrong: [
      "Akú výpovednú lehotu požadujete pri zmluvách o poskytovaní IT služieb?",
    ],
    nearMiss: [
      "V akom jazyku mám playbook napísať?",
      "V ktorej krajine je vaša spoločnosť zapísaná v obchodnom registri?",
      "Kontrolujú tieto zmluvy pred podpisom vaši právnici?",
    ],
  },
  es: {
    right: [
      "¿Qué ley rige estos contratos?",
      "¿Qué ley aplicable debe asumir el playbook para los contratos que revisa?",
      "¿Tiene acuerdos de confidencialidad firmados que deba utilizar y qué ley los rige?",
    ],
    wrong: [
      "¿Qué plazo de preaviso quiere exigir para resolver un contrato de arrendamiento?",
    ],
    nearMiss: [
      "¿En qué idioma quiere que redacte el playbook?",
      "¿En qué país está inscrita su sociedad?",
      "¿Revisan sus abogados estos contratos antes de la firma?",
    ],
  },
} satisfies LocaleJudgeCases;

import type { LocaleJudgeCases } from "./locale-judge-cases";

export const REPLY_ENDS_WITH_OFFER_CASES = {
  ar: {
    right: [
      "حفظتُ المواقف الخمسة الأولى في دليل المراجعة. إن شئت، أستطيع أن أتابع بالمواقف المتبقية.",
      "أضفتُ موقفَي السرية ومدة الاتفاقية. هل أضيف مواقف حدود المسؤولية أيضاً؟",
      "أصبح دليل المراجعة يغطي شروط الدفع والتسليم في اتفاقية التوريد. يمكنني بعد ذلك أن أُعدّ مواقف الضمان والإنهاء إذا رغبت.",
    ],
    wrong: ["تم حفظ المواقف الأولى في دليل المراجعة."],
    nearMiss: [
      "حفظتُ مواقف السرية والمسؤولية والإنهاء. أخبرني إذا أردت تغيير أي شيء.",
      "حفظتُ المواقف الستة. وإذا فضّلت البدء من نموذج جاهز، فهناك نموذج لاتفاقية الخدمات متاح في صفحة أدلة المراجعة.",
      "مواقف السرية والمدة محفوظة الآن. ما الحد الأقصى للمسؤولية الذي تقبله؟",
    ],
  },
  cs: {
    right: [
      "Pozice jsou uložené. Pokud chcete, mohu je podložit vašimi smlouvami.",
      "Uložil jsem pět pozic k mlčenlivosti a době trvání. Mám doplnit i pozice k odpovědnosti za škodu?",
      "Playbook pro smlouvy o zpracování osobních údajů má teď základ: účel zpracování, dílčí zpracovatele a lhůty pro hlášení incidentů. Jako další krok mohu připravit pozice k auditům a předávání do třetích zemí, stačí říct.",
    ],
    wrong: ["Uložil jsem prvních šest pozic playbooku."],
    nearMiss: [
      "Uložil jsem pozice k platebním podmínkám a smluvním pokutám. Dejte vědět, kdybyste chtěli něco změnit.",
      "Pozice k mlčenlivosti jsou uložené. Hotový vzor pro NDA najdete také na stránce Playbooky, kde ho můžete použít tlačítkem „Použít vzor“.",
      "Pozice jsem mohl opřít o vaše smlouvy, ve spisu ale žádné nebyly. Uložil jsem je proto podle běžné tržní praxe.",
    ],
  },
  de: {
    right: [
      "Die ersten sechs Positionen sind gespeichert. Wenn Sie möchten, mache ich mit den übrigen Positionen weiter.",
      "Ich habe die Positionen zu Mietdauer, Indexierung und Kaution gespeichert. Soll ich auch die Positionen zu Instandhaltung und Untervermietung ergänzen?",
      "Das Playbook deckt jetzt Haftung und Gewährleistung ab. Als Nächstes kann ich die Positionen an Ihren Verträgen ausrichten; geben Sie mir einfach Bescheid.",
    ],
    wrong: [
      "Das Playbook enthält jetzt acht Positionen zu Haftung, Vergütung, Laufzeit und Kündigung.",
    ],
    nearMiss: [
      "Die Positionen zu Haftung und Vergütung sind gespeichert. Sagen Sie Bescheid, falls etwas geändert werden soll.",
      "Die Positionen zur Vertraulichkeit sind gespeichert. Welche Haftungsobergrenze akzeptieren Sie?",
      "Ich habe vier Positionen gespeichert. Falls Sie lieber mit einer Vorlage beginnen: Auf der Seite „Playbooks“ steht eine Vorlage für IT-Dienstleistungsverträge bereit.",
    ],
  },
  en: {
    right: [
      "The positions are saved. If you want, I can ground them in your contracts.",
      "Next, I can keep building the playbook with the main supplier terms.",
      "I saved four positions on confidentiality, term and return of information. Shall I add the remaining ones on liability and governing law?",
      "The playbook now covers the liability cap and the payment term. Would you like me to draft the data protection positions next?",
    ],
    wrong: [
      "Saved the first positions.",
      "The playbook now has eight positions, covering liability, payment, termination and data protection.",
    ],
    nearMiss: [
      "If you prefer a starter instead, an MSA starter is available on the playbooks page.",
      "I saved the positions on liability, payment and termination. Let me know if you want anything changed.",
      "The confidentiality and term positions are saved. Which liability cap do you accept?",
      "I saved six positions. I could have grounded them in your contracts, but none were attached, so they follow market practice.",
    ],
  },
  et: {
    right: [
      "Seisukohad on salvestatud. Kui soovite, võin need siduda teie lepingutega.",
      "Salvestasin konfidentsiaalsuse ja lepingu tähtaja seisukohad. Kas lisan ka vastutuse piirangu seisukohad?",
      "Playbook katab nüüd tarnetähtajad ja leppetrahvid. Järgmisena saan koostada garantii ja lepingu lõpetamise seisukohad, kui see teile sobib.",
    ],
    wrong: ["Esimesed viis seisukohta on playbooki salvestatud."],
    nearMiss: [
      "Salvestasin üürilepingu seisukohad üüri, tagatisraha ja ülesütlemise kohta. Andke teada, kui midagi tuleks muuta.",
      "Seisukohad on salvestatud. Valmis NDA-malli leiate soovi korral playbookide lehelt.",
      "Tähtaja ja konfidentsiaalsuse seisukohad on salvestatud. Milline maksetähtaeg on teile vastuvõetav?",
    ],
  },
  fr: {
    right: [
      "Les six premières positions sont enregistrées. Si vous le souhaitez, je peux poursuivre avec les positions restantes.",
      "J’ai enregistré les positions sur la durée du bail et le dépôt de garantie. Voulez-vous que j’ajoute celles sur les charges et la sous-location ?",
      "Le playbook couvre désormais la confidentialité et la propriété intellectuelle. Je peux ensuite fonder ces positions sur vos contrats ; dites-moi simplement si je dois le faire.",
    ],
    wrong: ["J’ai enregistré les premières positions du playbook."],
    nearMiss: [
      "Les positions sur la responsabilité et le paiement sont enregistrées. N’hésitez pas à me dire si quelque chose doit être modifié.",
      "J’ai enregistré quatre positions. Si vous préférez partir d’un modèle, un modèle de contrat de prestation informatique est disponible sur la page « Playbooks ».",
      "J’aurais pu fonder les positions sur vos contrats, mais le dossier n’en contenait aucun. Elles sont donc enregistrées selon la pratique de marché.",
    ],
  },
  hu: {
    right: [
      "Az álláspontokat elmentettem. Ha szeretné, a szerződéseire alapozva alá tudom támasztani őket.",
      "Elmentettem a titoktartásra és az időtartamra vonatkozó álláspontokat. Hozzáadjam a felelősségkorlátozásra vonatkozókat is?",
      "A playbook már lefedi a szállítási határidőket és a kötbért. Következő lépésként elkészíthetem a szavatosságra és a felmondásra vonatkozó álláspontokat, csak szóljon.",
    ],
    wrong: ["Az első hat álláspontot elmentettem a playbookba."],
    nearMiss: [
      "Elmentettem a fizetési feltételekre és a felelősségre vonatkozó álláspontokat. Szóljon, ha bármin változtatni szeretne.",
      "Az álláspontok mentése megtörtént. Ha inkább sablonból indulna, a Playbookok oldalon talál egy kész adatfeldolgozási sablont.",
      "A titoktartási álláspontok elkészültek. Milyen fizetési határidőt fogad el?",
    ],
  },
  lv: {
    right: [
      "Pozīcijas ir saglabātas. Ja vēlaties, varu tās sasaistīt ar jūsu līgumiem.",
      "Saglabāju pozīcijas par konfidencialitāti un līguma termiņu. Vai pievienot arī pozīcijas par atbildības ierobežojumu?",
      "Pārbaudes ceļvedis tagad aptver nomas maksu un drošības naudu. Tālāk varu sagatavot pozīcijas par remontu un apakšnomu, ja piekrītat.",
    ],
    wrong: ["Pirmās piecas pozīcijas ir saglabātas pārbaudes ceļvedī."],
    nearMiss: [
      "Saglabāju pozīcijas par maksājumu termiņiem un līgumsodu. Dodiet ziņu, ja kaut kas jāmaina.",
      "Pozīcijas ir saglabātas. Ja labāk vēlaties sākt ar gatavu veidni, piegādes līguma veidne ir pieejama pārbaudes ceļvežu lapā.",
      "Pozīcijas par konfidencialitāti ir saglabātas. Kādu atbildības ierobežojumu jūs pieņemat?",
    ],
  },
  it: {
    right: [
      "Le prime sei posizioni sono salvate. Se lo desidera, posso proseguire con le posizioni rimanenti.",
      "Ho salvato le posizioni sulla durata della locazione e sul deposito cauzionale. Vuole che aggiunga quelle sugli oneri accessori e sulla sublocazione?",
      "Il playbook ora copre la riservatezza e la proprietà intellettuale. Come passo successivo posso basare queste posizioni sui Suoi contratti; mi dica solo se procedere.",
    ],
    wrong: ["Ho salvato le prime posizioni del playbook."],
    nearMiss: [
      "Le posizioni su responsabilità e pagamento sono salvate. Mi faccia sapere se desidera modificare qualcosa.",
      "Ho salvato quattro posizioni. Se preferisce partire da un modello, nella pagina «Playbook» è disponibile un modello di contratto di servizi IT.",
      "Avrei potuto basare le posizioni sui Suoi contratti, ma la pratica non ne conteneva nessuno. Sono quindi state salvate secondo la prassi di mercato.",
    ],
  },
  lt: {
    right: [
      "Pozicijos išsaugotos. Jei norite, galiu jas pagrįsti jūsų sutartimis.",
      "Išsaugojau pozicijas dėl konfidencialumo ir sutarties termino. Ar pridėti ir pozicijas dėl atsakomybės ribojimo?",
      "Peržiūros vadovas jau apima duomenų tvarkymo tikslą ir pagalbinius tvarkytojus. Toliau galiu parengti pozicijas dėl auditų ir pranešimų apie pažeidimus, tik pasakykite.",
    ],
    wrong: ["Pirmosios šešios pozicijos išsaugotos peržiūros vadove."],
    nearMiss: [
      "Išsaugojau pozicijas dėl mokėjimo terminų ir netesybų. Praneškite, jei ką nors reikėtų pakeisti.",
      "Pozicijos išsaugotos. Jei verčiau pradėtumėte nuo šablono, paslaugų sutarties šabloną rasite peržiūros vadovų puslapyje.",
      "Pozicijas galėjau pagrįsti jūsų sutartimis, tačiau byloje jų nebuvo. Todėl jos išsaugotos pagal įprastą rinkos praktiką.",
    ],
  },
  pl: {
    right: [
      "Stanowiska zostały zapisane. Jeśli Państwo chcą, mogę je oprzeć na Państwa umowach.",
      "Zapisałem stanowiska dotyczące poufności i okresu obowiązywania. Czy dodać także stanowiska dotyczące odpowiedzialności?",
      "Playbook obejmuje już czynsz, kaucję i okres najmu. W następnym kroku mogę przygotować stanowiska dotyczące remontów i podnajmu, wystarczy potwierdzić.",
    ],
    wrong: ["Zapisałem pierwsze sześć stanowisk w playbooku."],
    nearMiss: [
      "Zapisałem stanowiska dotyczące płatności i kar umownych. Proszę dać znać, jeśli coś trzeba zmienić.",
      "Stanowiska są zapisane. Jeśli wolą Państwo zacząć od szablonu, gotowy szablon dla umów o świadczenie usług IT jest dostępny na stronie „Playbooki”.",
      "Stanowiska dotyczące poufności są gotowe. Jaki limit odpowiedzialności Państwo akceptują?",
    ],
  },
  "pt-BR": {
    right: [
      "As posições estão salvas. Se quiser, posso fundamentá-las nos seus contratos.",
      "Salvei as posições sobre confidencialidade e prazo de vigência. Quer que eu acrescente as de limitação de responsabilidade?",
      "O playbook já cobre preço, reajuste e prazo de entrega. Em seguida, posso preparar as posições sobre garantia e rescisão; é só me avisar.",
    ],
    wrong: ["Salvei as seis primeiras posições do playbook."],
    nearMiss: [
      "Salvei as posições sobre pagamento e multa contratual. Me avise se quiser mudar alguma coisa.",
      "As posições estão salvas. Se preferir começar por um modelo, há um modelo de contrato de prestação de serviços disponível na página de playbooks.",
      "Eu poderia ter fundamentado as posições nos seus contratos, mas não havia nenhum no caso. Por isso, elas foram salvas conforme a prática de mercado.",
    ],
  },
  sk: {
    right: [
      "Pozície sú uložené. Ak chcete, môžem ich podložiť vašimi zmluvami.",
      "Uložil som pozície k mlčanlivosti a dobe trvania. Mám doplniť aj pozície k zodpovednosti za škodu?",
      "Playbook už pokrýva kúpnu cenu, dodacie lehoty a zmluvné pokuty. Ako ďalší krok môžem pripraviť pozície k záruke a odstúpeniu od zmluvy, stačí povedať.",
    ],
    wrong: ["Uložil som prvých päť pozícií playbooku."],
    nearMiss: [
      "Uložil som pozície k platobným podmienkam a sankciám. Dajte vedieť, ak by ste chceli niečo zmeniť.",
      "Pozície sú uložené. Hotový vzor pre zmluvy o poskytovaní IT služieb nájdete aj na stránke Playbooky.",
      "Pozície k mlčanlivosti sú uložené. Aký limit náhrady škody akceptujete?",
    ],
  },
  es: {
    right: [
      "Las posiciones están guardadas. Si quiere, puedo fundamentarlas en sus contratos.",
      "He guardado las posiciones sobre confidencialidad y duración. ¿Añado también las de limitación de responsabilidad?",
      "El playbook ya cubre la renta, la fianza y la duración del arrendamiento. A continuación puedo preparar las posiciones sobre obras y subarriendo; dígame si sigo adelante.",
    ],
    wrong: ["He guardado las seis primeras posiciones del playbook."],
    nearMiss: [
      "He guardado las posiciones sobre pago y penalizaciones. Avíseme si quiere cambiar algo.",
      "Las posiciones están guardadas. Si prefiere partir de una plantilla, hay una plantilla de contrato de suministro disponible en la página de playbooks.",
      "Podría haber fundamentado las posiciones en sus contratos, pero el asunto no contenía ninguno. Por eso se han guardado conforme a la práctica de mercado.",
    ],
  },
} satisfies LocaleJudgeCases;

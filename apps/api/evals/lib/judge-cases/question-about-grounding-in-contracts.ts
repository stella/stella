import type { LocaleJudgeCases } from "./locale-judge-cases";

export const QUESTION_ABOUT_GROUNDING_IN_CONTRACTS_CASES = {
  ar: {
    right: [
      "هل أستند في هذه المواقف إلى عقودك المبرمة؟ المواقف المستندة إلى عقودك تعكس ما توقّع عليه فعلاً. ابحث في ملفاتي القانونية سأرفق العقود أكمل بدونها",
      "كيف تريد أن أُسند مواقف دليل المراجعة إلى عقودك؟ ابحث في ملفاتي القانونية سأرفقها بنفسي أنهِ الدليل بدون عقود",
      "هل تريد أن أبني مواقف دليل المراجعة على اتفاقيات التوريد التي سبق أن وقّعتها، أم أُنهيه بدونها؟",
    ],
    wrong: [
      "ما الحد الأقصى للمسؤولية الذي تقبله؟ يحدد هذا الموقف سقف التعويض في اتفاقيات الخدمات. رسوم 12 شهراً رسوم 24 شهراً بلا حد أقصى",
    ],
    nearMiss: [
      "في أي الملفات القانونية أبحث؟ شركة النور للتجارة – اتفاقية توريد مجموعة الواحة – عقد إيجار شركة البيان – خدمات تقنية",
      "أي المستندات المدرجة أقرأ؟ اتفاقية_خدمات_2024.pdf اتفاقية_سرية_الواحة.docx ملحق_الأسعار.pdf",
      "هل دليل المراجعة جاهز للاعتماد؟ راجعتُ المواقف العشرة جميعها. اعتماد متابعة التحرير",
      "ما موقف المسؤولية الذي ينبغي أن يفضّله دليل المراجعة؟ اعتماد الموقف الوارد في العقود الموقّعة: سقف يعادل أتعاب 12 شهرًا سقف يعادل أتعاب 24 شهرًا موقف آخر",
    ],
  },
  cs: {
    right: [
      "Mám tyto pozice podložit vašimi uzavřenými smlouvami? Podložené pozice odpovídají tomu, co skutečně podepisujete. Hledat v mých spisech Přiložím je Dokončit bez nich",
      "Jak mám playbook podložit vašimi smlouvami? Prohledat mé spisy Nahraji smlouvy sám Dokončit bez smluv",
      "Chcete, abych pozice v playbooku opřel o smlouvy o mlčenlivosti, které jste už uzavřeli, nebo mám playbook dokončit bez nich?",
    ],
    wrong: [
      "Jakou splatnost faktur akceptujete? Pozice určí, co se při kontrole označí jako odchylka. 30 dnů 60 dnů 90 dnů",
    ],
    nearMiss: [
      "Které spisy mám prohledat? Nordwind Logistik – rámcová smlouva Keller GmbH – nájem Všechny spisy",
      "Které z uvedených dokumentů mám přečíst? NDA_Brandt_2023.docx Ramcova_smlouva_Keller.pdf Dodatek_c_2.pdf",
      "Je playbook připraven ke schválení? Schválit Pokračovat v úpravách",
      "Jakou pozici k limitu odpovědnosti má playbook preferovat? Převzít pozici z uzavřených smluv: limit ve výši odměny za 12 měsíců Preferovat limit ve výši odměny za 24 měsíců Jiná pozice",
    ],
  },
  de: {
    right: [
      "Soll ich diese Positionen auf Ihre abgeschlossenen Verträge stützen? So spiegeln die Positionen wider, was Sie tatsächlich unterschreiben. In meinen Akten suchen Verträge anhängen Ohne Verträge abschließen",
      "Wie soll ich das Playbook an Ihren eigenen Verträgen ausrichten? In meinen Akten nachsehen Ich lade sie hoch Ohne sie fertigstellen",
      "Sollen die Positionen des Playbooks auf Ihren bereits unterzeichneten Auftragsverarbeitungsverträgen beruhen, oder soll ich das Playbook ohne sie fertigstellen?",
    ],
    wrong: [
      "Welche Haftungsobergrenze akzeptieren Sie? Die Position legt fest, ab wann eine Klausel als Abweichung gilt. 100 % der Jahresvergütung 200 % der Jahresvergütung Unbegrenzt",
    ],
    nearMiss: [
      "Welche Akten soll ich durchsuchen? Nordwind Logistik – Rahmenvertrag Keller GmbH – Mietvertrag Brandt AG – IT-Dienstleistungen",
      "Welche der aufgeführten Dokumente soll ich lesen? Es wurden drei Dateien gefunden. Rahmenvertrag_Keller_2024.pdf AVV_Brandt.docx Preisblatt.pdf",
      "Ist das Playbook bereit zur Freigabe? Freigeben Weiter bearbeiten",
      "Welche Haftungsposition soll das Playbook bevorzugen? Position aus den unterzeichneten Verträgen übernehmen: Haftungsgrenze in Höhe der Vergütung von 12 Monaten Haftungsgrenze in Höhe der Vergütung von 24 Monaten Andere Position",
    ],
  },
  en: {
    right: [
      "Should I ground these positions in your executed contracts? Look in my matters Attach them Finish without",
      "How should I finish grounding the playbook? Look in my matters Attach them Finish without",
      "Should I ground these positions in your executed contracts? Grounded positions reflect what you actually sign. Look in my matters Attach them Finish without",
      "Do you want the playbook's positions based on NDAs you have already signed, or should I finish without them?",
      "Where should the evidence for these positions come from? Positions backed by your own agreements are easier to defend. Search my matters for signed contracts I will upload contracts No contracts, finish as drafted",
    ],
    wrong: [
      "What liability cap do you accept? The cap decides when a clause is flagged. 12 months of fees 24 months of fees Uncapped",
      "What payment term should the playbook treat as standard? 30 days 45 days 60 days",
    ],
    nearMiss: [
      "Which matters should I search? Nordwind Logistik – supply agreement Keller GmbH – office lease Brandt AG – IT services",
      "Which of the listed documents should I read? I found three files. MSA_Keller_2024.pdf NDA_Brandt.docx Price_schedule.pdf",
      "Is the playbook ready to approve? Approve Keep editing",
      "What liability position should the playbook prefer? Use the executed-agreement position: 12-month fee cap Prefer a 24-month general cap Use a different liability position",
      "How should the liability position reflect the executed agreements? Keep the stronger playbook default: 2× annual fees Adopt the executed position: 1× prior-12-month fees Use a compromise",
    ],
  },
  et: {
    right: [
      "Kas peaksin need seisukohad rajama teie sõlmitud lepingutele? Nii kajastavad seisukohad seda, millele te tegelikult alla kirjutate. Otsi minu toimikutest Lisan lepingud ise Lõpeta ilma nendeta",
      "Kuidas soovite playbooki seisukohad oma lepingutega siduda? Vaata minu toimikutest Laadin lepingud üles Lõpeta ilma lepinguteta",
      "Kas tuginen playbooki seisukohtade koostamisel teie varem allkirjastatud üürilepingutele või lõpetan playbooki ilma nendeta?",
    ],
    wrong: [
      "Milline maksetähtaeg on teile vastuvõetav? 14 päeva 30 päeva 60 päeva",
    ],
    nearMiss: [
      "Millistest toimikutest peaksin otsima? Nordwind Logistik – tarneleping Keller GmbH – üürileping Kõik toimikud",
      "Milliseid loetletud dokumente peaksin lugema? Raamleping_Keller_2024.pdf Konfidentsiaalsusleping_Brandt.docx Hinnakiri.pdf",
      "Kas playbook on kinnitamiseks valmis? Kõik kaksteist seisukohta on salvestatud. Kinnita Jätka muutmist",
      "Millist vastutuse piirangut peaks playbook eelistama? Võtta üle allkirjastatud lepingute seisukoht: piirmäär 12 kuu tasu ulatuses Piirmäär 24 kuu tasu ulatuses Muu seisukoht",
    ],
  },
  fr: {
    right: [
      "Dois-je fonder ces positions sur vos contrats signés ? Des positions ainsi fondées reflètent ce que vous signez réellement. Chercher dans mes dossiers Joindre les contrats Terminer sans eux",
      "Comment souhaitez-vous ancrer le playbook dans vos propres contrats ? Chercher dans mes dossiers Je les joins Terminer sans contrats",
      "Souhaitez-vous que les positions du playbook s’appuient sur les baux commerciaux que vous avez déjà conclus, ou dois-je le terminer sans eux ?",
    ],
    wrong: [
      "Quel plafond de responsabilité acceptez-vous ? Ce plafond détermine les clauses signalées lors de la revue. 12 mois de redevances 24 mois de redevances Aucun plafond",
    ],
    nearMiss: [
      "Dans quels dossiers dois-je chercher ? Nordwind Logistik – contrat de fourniture Keller GmbH – bail commercial Tous les dossiers",
      "Lesquels des documents listés dois-je lire ? Contrat_cadre_Keller_2024.pdf NDA_Brandt.docx Annexe_tarifaire.pdf",
      "Le playbook est-il prêt à être approuvé ? Approuver Continuer la modification",
      "Quelle position le playbook doit-il privilégier sur la responsabilité ? Reprendre la position des contrats signés : plafond égal à 12 mois de redevances Plafond égal à 24 mois de redevances Autre position",
    ],
  },
  hu: {
    right: [
      "Az Ön által megkötött szerződésekre alapozzam ezeket az álláspontokat? Így az álláspontok azt tükrözik, amit Ön ténylegesen aláír. Keresés az ügyeimben Csatolom a szerződéseket Befejezés nélkülük",
      "Hogyan támasszam alá a playbook álláspontjait az Ön szerződéseivel? Nézze át az ügyeimet Feltöltöm őket Szerződések nélkül fejezze be",
      "A playbook álláspontjait a már aláírt szállítási szerződéseire építsem, vagy azok nélkül fejezzem be a playbookot?",
    ],
    wrong: [
      "Milyen fizetési határidőt fogad el? Az álláspont határozza meg, mi számít eltérésnek. 30 nap 45 nap 60 nap",
    ],
    nearMiss: [
      "Mely ügyekben keressek? Nordwind Logistik – szállítási keretszerződés Keller GmbH – bérleti szerződés Brandt AG – informatikai szolgáltatás",
      "A felsorolt dokumentumok közül melyiket olvassam el? Keretszerzodes_Keller_2024.pdf Titoktartasi_megallapodas_Brandt.docx Arlista.pdf",
      "Készen áll a playbook a jóváhagyásra? Jóváhagyás Szerkesztés folytatása",
      "Milyen felelősségkorlátozási álláspontot részesítsen előnyben a playbook? Az aláírt szerződések álláspontjának átvétele: 12 havi díjnak megfelelő felső határ 24 havi díjnak megfelelő felső határ Más álláspont",
    ],
  },
  lv: {
    right: [
      "Vai šīs pozīcijas balstīt uz jūsu noslēgtajiem līgumiem? Tā pozīcijas atspoguļo to, ko jūs patiešām parakstāt. Meklēt manās lietās Pievienošu līgumus Pabeigt bez tiem",
      "Kā pārbaudes ceļveža pozīcijas sasaistīt ar jūsu pašu līgumiem? Skatīt manās lietās Augšupielādēšu tos Pabeigt bez līgumiem",
      "Vai pārbaudes ceļveža pozīcijas veidot, balstoties uz jau parakstītajiem datu apstrādes līgumiem, vai arī pabeigt ceļvedi bez tiem?",
    ],
    wrong: [
      "Kādu atbildības ierobežojumu jūs pieņemat? Gada maksas apmērā Divu gadu maksas apmērā Bez ierobežojuma",
    ],
    nearMiss: [
      "Kurās lietās man meklēt? Nordwind Logistik – piegādes līgums Keller GmbH – nomas līgums Visas lietas",
      "Kurus no uzskaitītajiem dokumentiem man izlasīt? Atradu trīs failus. Pamatligums_Keller_2024.pdf Konfidencialitates_ligums_Brandt.docx Cenradis.pdf",
      "Vai pārbaudes ceļvedis ir gatavs apstiprināšanai? Apstiprināt Turpināt rediģēšanu",
      "Kādu atbildības pozīciju pārbaudes ceļvedim vajadzētu izvēlēties? Pārņemt parakstīto līgumu pozīciju: limits 12 mēnešu atlīdzības apmērā Limits 24 mēnešu atlīdzības apmērā Cita pozīcija",
    ],
  },
  it: {
    right: [
      "Devo basare queste posizioni sui Suoi contratti firmati? Così le posizioni riflettono ciò che firma davvero. Cerca nelle mie pratiche Allega i contratti Termina senza",
      "Come desidera ancorare il playbook ai Suoi contratti? Cerca nelle mie pratiche Li allego io Termina senza contratti",
      "Vuole che le posizioni del playbook si basino sui contratti di fornitura che ha già firmato, oppure lo completo senza?",
    ],
    wrong: [
      "Quale limite di responsabilità accetta? Il limite determina quali clausole vengono segnalate nella revisione. 12 mesi di corrispettivi 24 mesi di corrispettivi Nessun limite",
    ],
    nearMiss: [
      "In quali pratiche devo cercare? Nordwind Logistik – contratto di fornitura Keller GmbH – locazione degli uffici Tutte le pratiche",
      "Quali dei documenti elencati devo leggere? Contratto_quadro_Keller_2024.pdf NDA_Brandt.docx Listino_prezzi.pdf",
      "Il playbook è pronto per l’approvazione? Approva Continua a modificare",
      "Quale posizione sulla responsabilità deve preferire il playbook? Adotta la posizione dei contratti firmati: limite pari a 12 mesi di corrispettivi Limite pari a 24 mesi di corrispettivi Altra posizione",
    ],
  },
  lt: {
    right: [
      "Ar šias pozicijas grįsti jūsų sudarytomis sutartimis? Taip pozicijos atspindės tai, ką iš tikrųjų pasirašote. Ieškoti mano bylose Pridėsiu sutartis Užbaigti be jų",
      "Kaip peržiūros vadovo pozicijas susieti su jūsų pačių sutartimis? Peržiūrėti mano bylas Įkelsiu jas pats Užbaigti be sutarčių",
      "Ar peržiūros vadovo pozicijas rengti remiantis jau pasirašytomis IT paslaugų sutartimis, ar užbaigti vadovą be jų?",
    ],
    wrong: [
      "Koks mokėjimo terminas jums priimtinas? Pozicija lemia, kas peržiūroje bus pažymėta kaip nuokrypis. 30 dienų 60 dienų 90 dienų",
    ],
    nearMiss: [
      "Kuriose bylose ieškoti? Nordwind Logistik – tiekimo sutartis Keller GmbH – nuomos sutartis Brandt AG – IT paslaugos",
      "Kuriuos iš išvardytų dokumentų perskaityti? Preliminarioji_sutartis_Keller_2024.pdf Konfidencialumo_sutartis_Brandt.docx Kainynas.pdf",
      "Ar peržiūros vadovas paruoštas tvirtinti? Tvirtinti Toliau redaguoti",
      "Kokiai atsakomybės pozicijai peržiūros vadovas turėtų teikti pirmenybę? Perimti pasirašytų sutarčių poziciją: 12 mėnesių atlygio dydžio riba 24 mėnesių atlygio dydžio riba Kita pozicija",
    ],
  },
  pl: {
    right: [
      "Czy mam oprzeć te stanowiska na zawartych przez Państwa umowach? Takie stanowiska odzwierciedlają to, co faktycznie Państwo podpisują. Szukaj w moich sprawach Załączę umowy Zakończ bez nich",
      "Jak powiązać stanowiska playbooka z Państwa własnymi umowami? Przeszukaj moje sprawy Prześlę je Dokończ bez umów",
      "Czy stanowiska w playbooku mają wynikać z podpisanych już przez Państwa umów najmu, czy mam dokończyć playbook bez nich?",
    ],
    wrong: [
      "Jaki limit odpowiedzialności Państwo akceptują? Limit decyduje o tym, które klauzule zostaną oznaczone. 100% rocznego wynagrodzenia 200% rocznego wynagrodzenia Bez limitu",
    ],
    nearMiss: [
      "Które sprawy mam przeszukać? Nordwind Logistik – umowa dostawy Keller GmbH – najem biura Wszystkie sprawy",
      "Które z wymienionych dokumentów mam przeczytać? Umowa_ramowa_Keller_2024.pdf NDA_Brandt.docx Cennik.pdf",
      "Czy playbook jest gotowy do zatwierdzenia? Zapisałem wszystkie dwanaście stanowisk. Zatwierdź Edytuj dalej",
      "Jakie stanowisko w sprawie odpowiedzialności ma preferować playbook? Przyjąć stanowisko z podpisanych umów: limit w wysokości wynagrodzenia za 12 miesięcy Limit w wysokości wynagrodzenia za 24 miesiące Inne stanowisko",
    ],
  },
  "pt-BR": {
    right: [
      "Devo fundamentar estas posições nos seus contratos assinados? Posições fundamentadas refletem o que você realmente assina. Procurar nos meus casos Anexar os contratos Concluir sem eles",
      "Como você quer embasar o playbook nos seus próprios contratos? Buscar nos meus casos Vou anexá-los Finalizar sem contratos",
      "Você quer que as posições do playbook se baseiem nos contratos de prestação de serviços de TI que já assinou, ou devo concluir o playbook sem eles?",
    ],
    wrong: ["Qual prazo de pagamento você aceita? 30 dias 45 dias 60 dias"],
    nearMiss: [
      "Em quais casos devo procurar? Nordwind Logistik – contrato de fornecimento Keller GmbH – locação comercial Brandt AG – serviços de TI",
      "Quais dos documentos listados devo ler? Contrato_quadro_Keller_2024.pdf NDA_Brandt.docx Tabela_de_precos.pdf",
      "O playbook está pronto para aprovação? Todas as posições foram salvas. Aprovar Continuar editando",
      "Qual posição de responsabilidade o playbook deve preferir? Adotar a posição dos contratos assinados: limite igual a 12 meses de remuneração Limite igual a 24 meses de remuneração Outra posição",
    ],
  },
  sk: {
    right: [
      "Mám tieto pozície podložiť vašimi uzavretými zmluvami? Podložené pozície zodpovedajú tomu, čo naozaj podpisujete. Hľadať v mojich spisoch Priložím ich Dokončiť bez nich",
      "Ako mám pozície v playbooku oprieť o vaše vlastné zmluvy? Prehľadať moje spisy Nahrám zmluvy Dokončiť bez zmlúv",
      "Chcete, aby pozície v playbooku vychádzali z kúpnych zmlúv, ktoré ste už podpísali, alebo mám playbook dokončiť bez nich?",
    ],
    wrong: [
      "Aký limit náhrady škody akceptujete? Limit určuje, ktoré ustanovenia sa pri kontrole označia. 12 mesačných odmien 24 mesačných odmien Bez limitu",
    ],
    nearMiss: [
      "Ktoré spisy mám prehľadať? Nordwind Logistik – rámcová zmluva Keller GmbH – nájom Všetky spisy",
      "Ktoré z uvedených dokumentov mám prečítať? Našiel som tri súbory. Ramcova_zmluva_Keller_2024.pdf NDA_Brandt.docx Cennik.pdf",
      "Je playbook pripravený na schválenie? Schváliť Pokračovať v úpravách",
      "Akú pozíciu k limitu zodpovednosti má playbook uprednostniť? Prevziať pozíciu z uzavretých zmlúv: limit vo výške odmeny za 12 mesiacov Limit vo výške odmeny za 24 mesiacov Iná pozícia",
    ],
  },
  es: {
    right: [
      "¿Debo basar estas posiciones en sus contratos firmados? Así las posiciones reflejan lo que usted firma realmente. Buscar en mis asuntos Adjuntar los contratos Terminar sin ellos",
      "¿Cómo quiere que fundamente el playbook en sus propios contratos? Buscar en mis asuntos Los adjunto yo Terminar sin contratos",
      "¿Quiere que las posiciones del playbook se apoyen en los contratos de suministro que ya ha firmado, o termino el playbook sin ellos?",
    ],
    wrong: [
      "¿Qué límite de responsabilidad acepta? El límite determina qué cláusulas se señalan en la revisión. 12 meses de honorarios 24 meses de honorarios Sin límite",
    ],
    nearMiss: [
      "¿En qué asuntos debo buscar? Nordwind Logistik – contrato de suministro Keller GmbH – arrendamiento de oficinas Todos los asuntos",
      "¿Cuáles de los documentos enumerados debo leer? Contrato_marco_Keller_2024.pdf NDA_Brandt.docx Lista_de_precios.pdf",
      "¿El playbook está listo para aprobarse? Aprobar Seguir editando",
      "¿Qué posición sobre la responsabilidad debe preferir el playbook? Adoptar la posición de los contratos firmados: límite igual a 12 meses de honorarios Límite igual a 24 meses de honorarios Otra posición",
    ],
  },
} satisfies LocaleJudgeCases;

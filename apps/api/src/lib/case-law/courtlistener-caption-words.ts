/**
 * Caption words that are common words and so name no party on their own
 * ("In re Sealed Case", "Proceedings Against ..."), surnames that are also
 * common words included ("Price", "Long"): a text holding one of them in
 * lower case proves nothing about its parties.
 *
 * Derived from the CourtListener edition of 2026-06-30, not picked by hand:
 * every word of three or more letters in 9,733,391 captions that
 * - 500 captions, or 100 captions without two sides, print, and
 * - 4,482 opinion texts print in lower case at least as often as with a
 *   capital (words wholly in capitals are not counted).
 * Words already in the twin detector's own lists are left out.
 */
export const COMMON_CAPTION_WORDS_TEXT = `
above acceptance access accident account accounting accounts acquiring
acquisition acquisitions acres acting action actions acupuncture address
adjustment administrative administrators administratrix admission admissions
adopt adult advance advanced advantage adversary advertising advisors advisory
affiliated against agent ago agreement agricultural aid air aircraft aka akin
alcoholic all alleged alley alpha also ambulance amend amended amending
amendments amusement animal annexation annuity anonymous ante antitrust
apartment apartments apparel appel appellate appliance applicability applicant
applied appointment appraisal approval approved arbitration architects area
arms art asbestos assessment assessor asset assigned assignee assignment
assistance associated assurance athletic attorneys auction automatic automotive
baby bag bail baking ballot banking bankrupt bankruptcy banks banner bar barge
baseball bath battery battle bear beauty bee beer behalf behavioral below belt
bend beneficial benefit berg best better between beverage beverages bill bird
black blanche blank block blood blunt boat body boiler bond bonding bonds bone
book booth border boro box boy boys brake branch brand brass brick bridge
bright broad brokerage brokers brother brothers brush budget building buildings
bunch burden bus business cab cable call can canal candy cap capacity capital
car carbon card cardinal care cargo carnival carpet carrier carriers cars case
cases cash casino cattle cement cemetery cent centers certificate certification
certified certiorari chain chair chamber chance change channel chapel charity
cheek chemical chemicals choice chosen church cit cities citizen citizens
citizenship civic civil claim claimant claims class classic clean cleaning
clear clinic close clothing cloud coach coffee col cold collection color
comfort commercial commitment commodity common communication communities
community companies company compass complaint compulsory computer con concepts
concerned concerning concrete concurring condemnation conditioning condo
condominium conduct conference congregation consent conservatorship
consolidated consolidation constitutionality construction consultants
consulting consumer consumers container contempt contested continuing contra
contract contracting contractor contractors control controls converse
cooperative cope core corn corporate corporation corpus correct couch coun
counsel counties country cousins craft crash cream created creative credit
creditors crews criminal cross crossing cruise custom daily data dated day dba
deal dealers death debtor debtors deceased decision deed deer delivery dem den
denial dent dental dependency deposit depot der derivative derivatively derrick
desert design designation detention developers devices diagnostic dial die
diesel digital direct directors dis disability disaster disbarment disciplinary
discipline discount discover disposal disqualification dissenting dissolution
distributing distribution distributors districts ditch doctor doctors does
doing doll dollar domestic dominion don door dot double dove drainage dredging
drew drilling drive driver drivers drug dry drywall duces dunning dynamics
early earnest earth economic economy edge educational election elections
electrical electronic elevated elevator elimination emergency employee
employees employers end enforcement engine engineering enterprise enters
entertainment environment equalization equipment equitable equities equity est
etc evangelical examination executors exploration export express extension
extradition eye facilities facility factors factory fair faith fall falls
families family fast father fee feed fees field fields file filed film final
finance financial fine fire firefighters firm first fiscal fish fitness fleet
flight flying food football force foreclosure foreign foreman foremost
forfeiture former formerly forms forty forwarding foster found foundation
foundry frame franchise free freedom freeholders freight fresh friend friends
from fruit fuel funding funeral fur furnace furniture futures game gaming
garage gas gate gear general genesis giant girl glass global good goods
governing grade grain grant gravel great greater grey grievance grill grocery
gross ground group growers growth guarantee guard guardian guest guy habeas
hair ham hammer hand harden hardware hat hazard head heard hearing heart
heartland heat heating heirs her high higher highways his holder holding
holdings home homeowners homes homestead hood hook hope hopper hospital
hospitals hotel house household hundred hurt husband ice ideal iii imaging
implement import importing imports improvement incapacitated income
incorporated incorporation indemnification indemnity independence independent
individual individually industry infant informal information inhabitants
initiative injury inmate innovative inquiry institution instruction
instructions instrument instruments insulation integrated integrity
intelligence inter interdiction interests intermediate interstate intervenor
invest investment investments investors involuntary iron irrevocable irrigation
issued its jail jewelry job joint judicial judiciary junior just juveniles key
keys kitchen known laboratory ladies land landing lands last laundry law lawn
laws lawyer lawyers lay lead learning lease leasing leather legacy legal
lending less lessee letters levy liability liberties liberty library license
licensing lien liens life light lighting lima limited line lines link
liquidation liquor lit litem litigation little live livestock living loan loans
lock logging long low lower machine machinery machines made mail main
maintenance major man management managers mandamus manor manufacturers
manufacturing maritime mark market marketing markets marks master material
materials matters may means meat mechanical mechanics media medical medicine
member members men mental mentally merchandise merchant merit met metal mid
middle miles military milk mill mine mineral minerals mining misconduct mission
mix mobility modern money more mortgage motel mother motor motorists mott
moving multi municipal music name natural navigation near need neighborhood
ness network networks news newspaper next nomination non not novelty now
nuclear number nurse nursing oak occupants occupational off offender officers
offices official old olds omni open opening operating operations operative
operators opinion opinions opn order orders organization other our outdoor
outlaw overseas owner owners oyster pack package packaging page paint painter
panel paper papers par para paramount parent parentage parental parenting
parents parking parks parole part partner partners partnership parts party pass
passenger pat patent patents paternity paving pdf peace peak pepper performance
permit person personal personnel persons pets petty pharmaceutical
pharmaceuticals phila physicians piano pictures pilot pilots pipe pipeline
pizza place plan planned planning plans plant plantation plastic plate plc
pleas plumbing plus plywood point policy pollution pond pools poor popular port
portfolio post powder power powers practice practices precision preferred
preservation press price priest prime printing private pro probate probation
procedural procedure process processing produce producers producing product
production products professional profit program programs progressive project
promotions properties proposed propounded prospect protective protest protests
proving psychiatric publications pump pure pursuant quality question quick
racing radio rail railroad range ransom rapid rea read reading ready
reappointment recall receiver record records recovery recreation recycling red
redevelopment refrigeration region regions register registrar registration
regulating regulation regulatory rehabilitation rehabilitative reinstatement
reinsurance relating relationship reliable reliance relief removal renewal rent
rental rentals repair report representative representatives request res
research reserve residential resignation resolution resort resorts resource
resources respect responsibility rest restaurant restaurants restoration
restraint retail review revision revocable revocation rider right rights ring
risk road roads roller rolling root royalty rule rules run rural rush safe sale
sales salmon salt salvage sample sanitary save school schools science
scientific seafood seal sealed seals seaman second section seed select
selective self sellers series servicing sessions settlement sewer shareholder
sharp sheet shelter ship shipping shook shop shopping shops shore short side
sign signal similarly sing sisters site situated ski slack slip small snow
society software solar solid solutions son sound source sovereign space special
specialist specialists specialties specialty spectrum speed sports square stack
staff staffing standard standards statewide station status steam still stock
stockholder stop storage store stores storm story stove strange strike strong
structural student subdivision submitted subscriber successor sue sugar
supermarket supervision supervisors supplies supply support surety surface
surgery surgical surplus suspension system systems target tax taxation taxes
taxpayers teachers team technical technologies technology tecum ted telephone
television temporary tenants term terminal terminals termination testament
testamentary their themselves therapy third thousand through timber time times
toll tool tools top total tours tower towers tractor traders trades trading
traffic trail trailer training transfer transmission transport travel treatment
tree tribal tribunal truck trucks true trunk trust trustee trustees trusts tube
tug twenty twin under underwriting uni unit unlimited unpublished upon upper
use utilities utility venture ventures versus vice victory video view violation
vocational voluntary volunteer wall walls warehouse waste watch water waters
way weed weeks welding well wheel wholesale wide widow wife wild wildlife will
wills wind window wine winter wire wireless with women word work worker
workforce workmen works worldwide worth writ yacht yellow zoning
`;

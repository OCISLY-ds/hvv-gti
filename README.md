# hvv-gti

Werkzeuge für die HVV-Schnittstelle (Geofox GTI, <https://gti.geofox.de/>): Pünktlichkeitsstatistik der **S5 (Stade – Neugraben – Hamburg), S7 (Bergedorf – Hamburg), X30 (Bergedorf ↔ Harburg), RE5 (Stade ↔ Hamburg/Cuxhaven) und Bus 234 (Bergedorf – Leuschnerstraße)** und ein Zuglauf Stade – Hamburg in Grafana, dazu die Pünktlichkeit **aller S- und U-Bahn-Linien** in Hamburg, ein Diagramm der **API-Anfragen pro Sekunde** sowie eine Bewertung, ob eine Live-Karte mit Bussen und Bahnen machbar ist.

```
GTI (departureList, getVehicleMap) --> Collector (Docker) --> InfluxDB (Bucket hvv) --> Grafana-Dashboards
```

- `hvv_gti/` – Python (nur Standardbibliothek plus `tzdata`): GTI-Client mit HMAC-Signatur, Collector, Influx-Writer, CLI
- `grafana/dashboards/hvv-s5-puenktlichkeit.json` – Pünktlichkeits-Dashboard (Flux)
- `grafana/dashboards/hvv-zuglauf-stade-hamburg.json` – Zuglauf Stade – Hamburg (RE5 und S5, Zug-ID, Position, Verspätung je Halt)
- `grafana/dashboards/hvv-netz-s-u-bahn.json` – Pünktlichkeit und Verspätungen aller S- und U-Bahn-Linien (Messung `hvv_network_stop`)
- `grafana/dashboards/hvv-api-nutzung.json` – Anfragen pro Sekunde, Latenz, Fehler und Aufrufe je Endpunkt (Messung `hvv_api_request`)
- `scripts/migrate_route_tags.py` – schreibt Altdaten (Tag `route` = „S5 Stade → Neugraben“) auf das neue Schema um
- `docs/live-map-evaluation.md` – Machbarkeit der Live-Karte
- `tests/` – 118 Tests gegen Fake-Server (`python3 -m unittest discover -s tests -t .`)

## Aufbau: Sammler | Routenplaner | Analyse

| Teil | Python-Code | Dateien außerhalb des Pakets | läuft auf |
|---|---|---|---|
| **Sammler** – fragt die GTI ab, schreibt InfluxDB und Spool-Pakete für GitHub | `hvv_gti/sammler/` (collector, network, sweep, trains, announcements, usage, influx, spool) | `docker-compose.yml` (Dienste `hvv-collector`, `hvv-shipper`), `grafana/`, `scripts/migrate_route_tags.py`, `scripts/add_line_logos.py` | Pi |
| **Routenplaner** – Webserver, Planer, Push, 3D-Bahnhöfe, Einlesen in die TimescaleDB | `hvv_gti/planer/` (web, planner, flow, push, webstats, tsdb, station*, icons, rastertiles, signals, extensions, geometry) | `map/`, `deploy/newhost/`, `scripts/build_stations.py`, `build_models.mjs`, `preview_station.py`, `fetch_signals.py`, `extract_places.py`, `tests/js/` | neue Maschine |
| **Gemeinsam** – GTI-Client, Konfiguration, Line Protocol, GitHub-Releases, Datentransfer (Export/Import) | `hvv_gti/gemeinsam/` (client, config, dedupe, lineproto, github, migrate) | | beide |
| **Analyse** – Matplotlib-Auswertungen der Sammler-Daten | `analyse/auswertung.py`, `analyse/montag_verspaetung.py` | Bilder in `analyse/ausgabe/` (nicht in Git) | wo die TimescaleDB erreichbar ist |

Die Befehle bleiben gleich (`python -m hvv_gti collect`, `serve-map`, `import-github` …), ebenso die Logger-Namen (`hvv_gti.collector` usw.).
`map/` und `deploy/` sind bewusst nicht verschoben: die laufenden Container binden `map/data` und die Compose-Dateien über diese Pfade ein.

### Analysen selbst laufen lassen

Braucht `pandas`, `matplotlib` und `psycopg` (`pip install pandas matplotlib "psycopg[binary]"`) und liest mit der Nur-Lese-Rolle `hvv_ro`
(Passwort aus `deploy/newhost/.env` oder Verbindung per `HVV_DSN`). Jede Analyse schreibt ein PNG nach `analyse/ausgabe/`.

```bash
python3 analyse/auswertung.py --help                       # alle Analysen
python3 analyse/auswertung.py puenktlichkeit               # Quote < 3 min je S-/U-Bahn-Linie
python3 analyse/auswertung.py tagesgang --linie S5 S3 U1 --wochentage 1 2 3 4 5
python3 analyse/auswertung.py heatmap --linie S5 --wert anteil --schwelle 5
python3 analyse/auswertung.py haltestellen --linie S5 --richtung Stade --top 15
python3 analyse/auswertung.py verlauf --mode X --top 6 --von 2026-11-15
python3 analyse/auswertung.py verteilung --linie S5 U3 --stunden 7 9
python3 analyse/auswertung.py ausfaelle --linie S2 S5 RE5 X35
```

Filter (alle Analysen): `--linie`, `--von`/`--bis` (Datum, Ortszeit), `--wochentage` (1 = Mo … 7 = So), `--stunden VON BIS`, `--top`, `--min-n`,
`--out`, `--dpi`; für Halt-Analysen zusätzlich `--mode` (S U X R B F), `--richtung`, `--station`, `--kind`, `--schwelle` (Minuten, ab denen ein
Halt als verspätet gilt). `tagesgang` kennt `--wert mittel|perzentil` und `--perzentil`, `heatmap` `--wert mittel|anteil`.

Für das Repo: `python3 analyse/auswertung.py alle` erzeugt jede Analyse einmal je Kategorie (S-Bahn, U-Bahn, RE/RB) in
`analyse/diagramme/<s-bahn|u-bahn|regional>/` (versioniert, mit Übersicht in `analyse/diagramme/README.md`); danach committen und pushen.
Einzelbilder ohne `--out` landen in `analyse/ausgabe/` (nicht in Git).
`python3 analyse/qualitaetsmonitor.py` liest die Zahlen aus dem [HVV-Qualitätsmonitor S-Bahn](https://www.hvv.de/de/ueber-uns/der-hvv/zahlen-daten-fakten/qualitaetsmonitor/s-bahn)
(stehen als Diagrammdaten im HTML: Pünktlichkeit 3-/6-Minuten-Grenze und Zuverlässigkeit, Netz und je Linie, monatlich ab Oktober 2025) in
`analyse/hvv_qualitaetsmonitor_s-bahn.csv` und legt sie als `analyse/diagramme/s-bahn/vergleich-qualitaetsmonitor-{3min,6min}.png` neben unsere
Messung. Der HVV veröffentlicht mit Verzug; neue Monate erscheinen im Vergleich, sobald man das Skript erneut laufen lässt (`--offline` nutzt nur die CSV).
`analyse/montag_verspaetung.py` (S-Bahn an einem klassischen Montag, je Linie ein Bild) liest noch aus InfluxDB auf dem Pi; die Bilder liegen in `analyse/diagramme/montag-verspaetung/`.

Standardmäßig sind **alle Linien** des Filters dabei (`--top` grenzt ein). Bis 8 Linien stehen in einem Diagramm mit fester Farbe je Linie, bei mehr Linien bekommt jede ein eigenes kleines Feld mit gleichen Achsen (die übrigen Linien grau im Hintergrund). Eine mit `--linie` genannte Linie ohne Daten wird gemeldet. `ausfaelle` zeigt alle Linien mit mindestens einem Ausfall und schreibt die Gründe in ein eigenes Bild (`ausfaelle-gruende.png`).

Branches: `main` = stabiler Stand, `dev` = Entwicklung.

## Einrichtung

### 1. GTI-Zugang

Zugangsdaten (Benutzer und Passwort) per Mail an **api@hochbahn.de** anfragen. Ohne sie läuft nichts gegen die echte API.

```bash
cp .env.example .env
# HVV_GTI_USER, HVV_GTI_PASSWORD und INFLUX_TOKEN eintragen
```

### 2. InfluxDB: Bucket und Tokens

Im Influx-UI (Port 8086, Organisation `Bergedorf`) einen Bucket `hvv` anlegen und zwei Tokens erzeugen:

- **Schreib-Token** für `hvv` → `INFLUX_TOKEN` in `.env` (Collector)
- **Lese-Token** für `hvv` → Grafana-Datenquelle

Eine Retention von 1–2 Jahren reicht: es entstehen nur ein paar tausend Punkte pro Tag.

### 3. Erst testen, dann dauerhaft laufen lassen

```bash
python3 -m hvv_gti check-name Stade                   # Haltestelle und ID finden
python3 -m hvv_gti departures Stade --line S5         # Abfahrten mit Verspätung
python3 -m hvv_gti departures Bergedorf --line X30 --types XPRESSBUS
python3 -m hvv_gti collect --dry-run --once           # gibt nur Line Protocol aus
```

Zum ersten echten Lauf (Stationsauflösung, Linienname `S5` und Tags `direction`/`origin` sind damit am 19.10.2026 bestätigt):

- Ankünfte: Der Account des Projektinhabers darf keine Ankunftstafeln abfragen (HTTP 403, `ArrivalList not allowed for user`). Deshalb ist `collect_arrivals` in `hvv_gti/gemeinsam/config.py` fest auf `False` gesetzt (nicht in der `.env`), und der Collector überspringt Ankünfte bei einem 403 ohnehin von selbst. Es zählen nur Abfahrten.

### 4. Collector starten

Claude hat keine Docker-Rechte, daher mit `sudo`:

```bash
sudo docker compose up -d --build
sudo docker logs -f hvv-collector
```

Danach einmal `python3 scripts/migrate_route_tags.py` ausführen (zuerst mit `--dry-run`): Es schreibt die bisherigen Punkte (Tag `route` = „S5 Stade → Neugraben“) auf das neue Schema um und löscht die alten Punkte. Bei laufendem alten Container nach dem Neustart noch einmal.

Der Container läuft im Host-Netz (`INFLUX_URL=http://localhost:8086`, der Port ist im iot-stack veröffentlicht), ist auf 128 MB RAM begrenzt und rotiert seine Logs.

### X-Busse

Alle X-Linien (Xpressbus, `getVehicleMap`-Typ `XPRESSBUS`, u. a. X3, X22, X30, X35, X80+) werden je Zyklus in einem eigenen Aufruf für das Gebiet `XBUS` in `hvv_gti/gemeinsam/config.py` (Hamburg und Umland, wie der Kartenausschnitt) abgefragt und im Format des S-/U-Bahn-Netzes in die Messung `hvv_xbus_stop` geschrieben (Tags `mode=X`, `line`, `station`, `kind`, `direction`; Felder `delay_s`, `actual`). Eine eigene Messung hält die S-/U-Bahn-Dashboards unverändert. Auf der Live-Karte sind die X-Busse standardmäßig dabei (magenta, mit Fahrwegen, Haltestellen ab Zoomstufe 11, deren Namen ab 14, Fahrten wie die Bahnen); ein Schalter „X-Busse anzeigen“ im Panel blendet sie im Browser aus und wieder ein (die Wahl merkt sich der Browser). `serve-map --no-xbus` lässt sie ganz weg. Es gibt noch kein Dashboard für die Messung.

Alle Regionalexpress- und Regionalbahn-Linien (RE1 bis RE8, RE20, RE70 ff., RB31 ff.; `getVehicleMap`-Typ `R_BAHN`, Namen `RE…`/`RB…`) fragt der Collector in einem eigenen Aufruf für das Gebiet `REGIONAL` in `hvv_gti/gemeinsam/config.py` ab (Messung `hvv_regional_stop`, Tags wie beim Netz mit `mode=R`, Horizont 900 s). Die Live-Karte zeigt ebenfalls alle RE und RB. Linienfarben der Karte kommen aus den offiziellen Geofox-Icons (`/api/colors`, z. B. S5 hellblau, S7 orange); RE sind rot, RB weiß (die Icons haben dafür keine Farbe). Im Panel der Karte lässt sich jede Kategorie (S-Bahn, U-Bahn, RE, RB, X-Busse, Sonstige) über ein Rechteck mit dem Symbol der Verkehrsart komplett aus- und einblenden, einschließlich Fahrwegen, Haltestellen, Fahrten und Legende; die Linienliste ist nach Kategorien gegliedert, RE und RB sind darin standardmäßig eingeklappt. Der Browser merkt sich die Wahl.

Alle Fähren (`getVehicleMap`-Typ `SCHIFF`; live geprüft: Hafenlinien 61, 62, 64, 68, 72, 73 sowie die Elbfähren 5160 Bleckede und 5170 Darchau) fragt der Collector in einem weiteren Aufruf für das Gebiet `FERRY` in `hvv_gti/gemeinsam/config.py` ab (Messung `hvv_ferry_stop`, Tags wie beim Netz mit `mode=F`, Horizont 900 s). Nur die Hafenlinien haben Echtzeit; bei den Elbfähren fehlt `delay_s`. Die Live-Karte und der Routenplaner zeigen Fähren noch nicht. Das Dashboard `hvv-faehren` (`grafana/dashboards/hvv-faehren.json`, Aufbau wie das Netz-Dashboard) zeigt Pünktlichkeit und Verspätungen der Fähren. Mit `Config(ferry=None)` wird der Aufruf abgeschaltet.

Bus 5 (Metrobus Hauptbahnhof/ZOB – Rathausmarkt – Dammtor – Hoheluftbrücke – Niendorf Markt / Burgwedel) wird auf drei Wegen erfasst: (1) als Abfahrtsroute am Rathausmarkt (`ROUTES` in `hvv_gti/gemeinsam/config.py`, Route `5` mit den Richtungen „Hauptbahnhof“ und „Niendorf / Burgwedel“, Messung `hvv_stop_event`, gleicher Aufruf wie Bus 4, also kein zusätzlicher Aufruf); das Dashboard *HVV Pünktlichkeit* zeigt sie in der Routenauswahl. (2) Jeder Halt jeder Fahrt in der Messung `hvv_bus_stop` (`BUS5` in `hvv_gti/gemeinsam/config.py`: ein `getVehicleMap`-Aufruf je Zyklus, Typ `METROBUS` im engen Gebiet um die Strecke, Linienfilter `lines=("5",)`, Tags wie beim Netz mit `mode=B`, Horizont 900 s); dazu das Dashboard `hvv-bus-5` (`grafana/dashboards/hvv-bus-5.json`). (3) Auf der Live-Karte als Kategorie „Metrobus“ (roter Schalter „B“, Fahrwege, Haltestellen ab Zoom 12,5, Popup mit Halteverlauf): `VehicleFeed` ruft dafür je Kartenabruf zusätzlich `getVehicleMap` für `BUS5` ab (der Typ umfasst alle Metrobusse, im Hauptabruf wären das einige Hundert Fahrten mehr). Mit `Config(bus=None)` bzw. `VehicleFeed(bus=None)` entfällt der Aufruf. Weitere Metrobuslinien ließen sich in `BUS5.lines` ergänzen.

### Routenplaner (Startseite von `hvv-map`)

`http://<host>:8090/` ist ein auf das Handy ausgelegter **Routenplaner** ohne Karte (`map/static/index.html`, `route.css`, `route.js`; keine Bibliotheken, Hell-/Dunkelmodus, als Startbildschirm-App installierbar). Start und Ziel können **Haltestellen, Privatadressen, Sehenswürdigkeiten (POI) oder der aktuelle Standort** sein: `/api/places?q=` ruft `checkName` mit dem Suchtyp `UNKNOWN` ab (Haltestellen, Adressen, POI; Antworten werden eine Stunde gemerkt, damit Tippen das GTI-Konto nicht aufbraucht). `/api/route` bekommt Haltestellen als nackte ID und alle anderen Orte als JSON (`type`, `id`, `name`, `city`, `x`, `y`; vom Server geprüft, `parse_place` in `hvv_gti/planer/planner.py`) und reicht sie als vollständiges `SDName` an `getRoute` weiter – nur so wählt die GTI die richtige Hausnummer statt irgendeiner gleichnamigen Straße. Der Fußweg zu und von einer Adresse erscheint als erste bzw. letzte Zeile der Verbindung. „Mein Standort“ (Standortknopf im Startfeld) braucht **HTTPS oder `localhost`**; sonst zeigt die Seite einen Hinweis und man tippt die Adresse ein. Zuletzt gesuchte Orte merkt sich der Browser. **Push-Nachrichten:** Wer eine Reise merkt und „Bei Umstieg und Verspätung benachrichtigen“ erlaubt, bekommt auch bei geschlossener App eine Nachricht, wenn die Fahrt ausfällt, der Anschluss laut Prognose verpasst wird oder die Ankunft ab 1 min später ist (danach bei 5, 10, … min), außerdem Erinnerungen 5 min vor der Abfahrt, 2 min vor jedem Umstieg bzw. Sitzenbleiben und 2 min vor der Ankunft (nach den Echtzeiten, jede nur einmal; eine schon verpasste Erinnerung kommt nicht nachträglich). Der Browser schickt sein Push-Abo und die Reise an `/api/push/watch`; `hvv_gti/planer/push.py` prüft jede Reise ab einer Stunde vor Abfahrt alle 3 Minuten, ab 15 Minuten vor Abfahrt bis 10 Minuten nach Ankunft jede Minute, mit einem GTI-Aufruf (gleiche Strecke und Abfahrt teilen sich einen) und sendet über `pywebpush`; Abos und Reisen liegen in `data/push.json`, der VAPID-Schlüssel in `data/vapid.pem`. Eingeschaltet wird das mit `HVV_PUSH_CONTACT` (https-Adresse oder `mailto:` als Kontakt für die Push-Dienste; im neuen Host-Compose ist es `PUBLIC_URL`), ohne den Wert gibt es die Push-Routen nicht (404) und die Seite bietet nur die Meldung bei offener Seite an. Auf dem iPhone geht Push erst ab iOS 16.4 und nur, wenn die Seite zum Home-Bildschirm hinzugefügt ist. Mit eigener Abfahrt (andere Fahrt als vorgeschlagen) wird die Reise nicht beobachtet. Der Service Worker `map/static/sw.js` zeigt die Nachrichten an.

Die **Live-Karte ist ausgeschaltet** (keine `getVehicleMap`-Abrufe des Kartenservers, `/api/vehicles`, `/api/tracks`, `/api/journey`, `/api/config`, `/tiles/*` und `live.html` antworten mit 404). Wieder einschalten: `serve-map --live-map` (im `command` von `hvv-map` in `docker-compose.yml`), dann liegt sie unter `/live.html`. Der Collector und seine Messreihen (auch die Netz-Abrufe für die Zuverlässigkeit im Planer) sind davon unberührt.

### Live-Karte und Linien-Logos

`hvv-map` (Port 8090, mit `--live-map` unter `http://<pi>:8090/live.html`) zeigt eine Karte von Hamburg und Umland mit den S- und U-Bahn-Gleisen (Linien, die sich eine Strecke teilen, nebeneinander wie auf dem Netzplan) sowie dem RE5 Cuxhaven–Stade–Hamburg (die übrigen Regionalzüge werden ausgefiltert) und den Zügen, deren Position aus den Abschnittszeiten von `getVehicleMap` (inkl. Verspätung) entlang der gelieferten Gleisgeometrie interpoliert wird. Der Server ruft `getVehicleMap` höchstens alle 30 s ab (ein gemeinsamer Cache, egal wie viele Browser offen sind); die Seite fragt `/api/vehicles` alle 10 s ab, um neue Verspätungen früher zu übernehmen, und zeichnet die Züge mit bis zu 60 Bildern pro Sekunde (`requestAnimationFrame`, nur der sichtbare Ausschnitt; wird das Zeichnen teuer, fällt sie auf 30 bzw. 15 fps zurück). Die Züge fahren mit Anfahr- und Bremsrampe (je 20 s), stehen 25 s an jeder Haltestelle (kennt die API die Abfahrt, rollt der Zug 25 s vorher ein) und tragen Logos der Linien (Legende, Zugsymbole, Popup; Klick auf die Legende blendet eine Linie aus). An jedem Zug zeigt ein Pfeil die Fahrtrichtung, darunter läuft ab Zoomstufe 11,5 der Countdown (`m:ss`) bis zum nächsten Halt, ab Zoomstufe 13 steht dessen Name darüber.

**Keine Sprünge:** Die `journeyID` der GTI zählt Fahrten relativ zum Abrufzeitfenster (`Fahrt 0`, `sdIndex 3`) und wechselt von Abruf zu Abruf, teils zwischen hintereinanderfahrenden Zügen; außerdem liefert die GTI manche Fahrten doppelt (gemessen: nur 69 % der IDs blieben beim nächsten Abruf gleich, rund 7 % der Fahrten waren doppelt). Der Server vergibt deshalb eigene Fahrt-IDs (`TripIds` in `hvv_gti/planer/web.py`) aus Linie, Haltepunktpaar und planmäßiger Startzeit (Startzeit minus Verspätung, ändert sich nicht) und blendet Dubletten aus.

**Geisterfahrten verspäteter Züge (Fehlerbehebung 07.11.2026):** Für einen verspäteten Zug liefert die GTI dieselbe Fahrt zweimal: die echte mit `realtimeDelay` (z. B. 6) und eine Geisterfahrt zur Planzeit mit 0 min; welche zuerst in der Antwort steht, wechselt von Abruf zu Abruf (gemessen an einer S3 mit +6 min am Hauptbahnhof; das waren auch die „7 % Dubletten“). Die Karte nahm die erste und zeigte den Zug deshalb teils pünktlich, der Collector schrieb mal 0, mal die echte Verspätung auf denselben Messpunkt (`hvv_network_stop`, `hvv_regional_stop`, `hvv_train_stop`). `hvv_gti/gemeinsam/dedupe.py` behält jetzt von Fahrten mit gemeinsamen Abschnitten die mit der größten Verspätung (Karte, Popup, Collector). Die GTI kennt Verspätungen nur in ganzen Minuten (`realtimeDelay` in Minuten, auch die Tafel liefert nur Vielfache von 60 s) und kein Abfahrtssignal; eine sekundengenaue Quelle gibt es in der GTI und, soweit recherchiert, öffentlich nicht.

**S5 Dollern – Stade:** Die GTI schneidet die S5 bei Dollern ab (Züge nach Neugraben beginnen dort, Züge nach Stade enden dort). `hvv_gti/planer/extensions.py` ergänzt für die Karte (nur dort, nie in den Messreihen) Stade – Agathenburg – Dollern aus dem Fahrplan der Abfahrtstafeln (Stade ab :36, Agathenburg ab :41, Dollern ab :44; Gegenrichtung 3 + 5 min) mit der Gleisgeometrie aus `map/seed/extensions.json`; die Verspätung kommt vom Nachbarabschnitt. Dafür gibt es einen zusätzlichen kleinen `getVehicleMap`-Abruf (S-Bahn, Gebiet um Stade, ±15 min) je Kartenaktualisierung. Ändert ein neuer Abruf den Fahrplan (z. B. eine Minute mehr Verspätung), springt der Zug nicht: Jeder Zug hat im Browser eine eigene Uhr (`map/static/motion.js`), die so gesetzt wird, dass er genau dort bleibt, wo er gerade zu sehen ist, und den Unterschied danach langsamer (0,3×) oder schneller (bis 2,5×) fahrend aufholt. Die Serverzeit für die Uhr kommt aus dem Feld `server` der Antwort (nicht aus der Zeit des gecachten Abrufs). Tests der Bewegung: `node --test tests/js/motion.test.js`.

**Eigener Standort:** Der Knopf unter dem Zoom-Schalter (MapLibre `GeolocateControl`) zeigt die GPS-Position als blauen Punkt mit Genauigkeitskreis (und Blickrichtung, wenn das Gerät sie liefert), zentriert die Karte darauf (höchstens Zoom 15) und folgt dem Standort, bis man die Karte verschiebt oder einen Zug antippt. Wurde der Zugriff im Browser schon erlaubt, startet die Ortung beim Laden von selbst. Browser erlauben die Standortabfrage nur über **HTTPS oder `localhost`**: über `http://<LAN-IP>:8090` ist der Knopf deaktiviert (z. B. per Reverse Proxy mit TLS oder Tailscale-HTTPS bereitstellen). Test: `node --test tests/js/locate.test.js`.

**Verspätungsplakette:** Neben der Verspätung (`+3`) zeigt ein roter Pfeil nach oben rechts, dass sie wächst, ein grüner nach unten links, dass der Zug sie abbaut (Vergleich mit der zuletzt angezeigten Verspätung; beim ersten Sehen mit dem Abschnitt davor, sonst kein Pfeil).

**Handy und Laptop:** Die Seite passt sich der Größe an. Auf dem Laptop schwebt das Popup am Zug (er wird mitgeführt), das Panel ist offen. Auf dem Handy (Breite ≤ 700 px oder Höhe ≤ 500 px) ist das Panel eingeklappt (Antippen der Kopfzeile öffnet es, die Wahl wird gemerkt), das Popup erscheint als Karte am unteren Rand (im Querformat links), die Karte rückt den Zug in den freien Bereich und führt ihn mit, bis man selbst verschiebt; ein Tipp auf die leere Karte schließt sie. Dazu größere Tippflächen (Trefferfläche 16 px, höhere Legendenzeilen), Bereiche außerhalb der Notch (`viewport-fit=cover`) und weniger Beschriftungen bei niedrigem Zoom.

**Popup:** Ein Klick auf einen Zug zeigt Linie und Ziel, eine lesbare Fahrt-Bezeichnung (`Fahrt 20:43 Uhr ab Wedel`: planmäßige Abfahrt am Ursprung und Ursprungshalt; die technische GTI-ID steht nur noch als Tooltip) und den kompletten Halteverlauf mit Plan- und Ist-Zeit sowie Verspätung je Halt (Ist und Verspätung erscheinen erst, wenn der Zug den Halt erreicht hat, kommende Halte zeigen nur den Plan; vergangene Halte grau, nächster Halt markiert, die Liste scrollt dorthin). Das Popup folgt dem Zug. Den Halteverlauf holt `/api/journey?id=…&m=…` mit einem Abruf der Fahrzeugart über 90 Minuten zurück und voraus; der Server cacht ihn 60 s und findet die Fahrt über ihre Abschnitte wieder, ein Klick auf einen weiteren Zug derselben Art kostet also keinen weiteren GTI-Aufruf.

Die Gleisgeometrie wird aus den Antworten gesammelt und in `map/data/tracks.json` gespeichert; direkt nach dem ersten Start sind deshalb nur die gerade fahrenden Linien vollständig, nach einigen Minuten das ganze Netz.

Basiskarte: ohne weitere Schritte ein dunkler Hintergrund aus OpenFreeMap-Vektorkacheln (https://openfreemap.org, ohne Schlüssel; die früheren CARTO-Rasterkacheln verlangen inzwischen einen API-Schlüssel). Eigene Vektorkacheln (Ansatz und tilemaker-Konfiguration von [FreiFahren/tile-server](https://github.com/FreiFahren/FreiFahren/tree/main/packages/tile-server), MIT) baut `sudo map/tiles/build.sh` aus den Geofabrik-Extrakten Hamburg, Niedersachsen und Schleswig-Holstein zu `map/data/hamburg.pmtiles`. Das Skript lädt rund 3 GB, schneidet mit osmium den Ausschnitt `BBOX` (Standard `8.6,53.1,10.65,53.95`: Cuxhaven, Stade, Buxtehude, Pinneberg, Elmshorn, Kaltenkirchen, Ahrensburg, Lüneburg) heraus und braucht auf dem Pi 4 etwa eine Stunde (anderer Ausschnitt: `sudo BBOX=lon1,lat1,lon2,lat2 map/tiles/build.sh`); der Server liefert die Datei per HTTP-Range, die Seite nimmt sie danach automatisch. Daten © OpenStreetMap-Mitwirkende.

Logos: Die GTI selbst liefert keine, wohl aber der Geofox-Icon-Service (`https://cloud.geofox.de/icon/line?lineKey=...`, ohne Login; der `lineKey` kommt aus `listLines`). `python -m hvv_gti icons` lädt alle Schienenlinien nach `data/icons/<Linie>.svg|png`, weitere Linien (auch Busse) lädt der Kartenserver bei Bedarf nach (`/icon/<Linie>.svg`). `scripts/add_line_logos.py` hat in den Grafana-Tabellen mit Linienspalte eine Spalte *Logo* ergänzt; Grafana liest sie aus `/public/img/hvv/`, dafür wird `data/icons` in den Grafana-Container gemountet (siehe unten).

```bash
sudo docker compose up -d --build hvv-map
```

Grafana-Mount in `~/iot-stack/docker-compose.override.yml` (unter `services.grafana`):

```yaml
    volumes:
      - /home/florian/projects/hvv-gti/data/icons:/usr/share/grafana/public/img/hvv:ro
```

danach `cd ~/iot-stack && sudo docker compose up -d grafana` und die vier Dashboards neu importieren.

### 5. Grafana

1. Datenquelle **InfluxDB** hinzufügen: Name `HVV InfluxDB` (UID `hvv-influx`, dann ist sie im Dashboard vorausgewählt), Query Language **Flux**, URL `http://influxdb:8086` (im iot-stack), Organisation `Bergedorf`, Default Bucket `hvv`, Lese-Token.
2. Dashboards → Import → `grafana/dashboards/hvv-s5-puenktlichkeit.json`, `grafana/dashboards/hvv-zuglauf-stade-hamburg.json`, `grafana/dashboards/hvv-netz-s-u-bahn.json` und `grafana/dashboards/hvv-api-nutzung.json`. Die Variable *Datenquelle* listet alle InfluxDB-Datenquellen, also bei Bedarf `HVV InfluxDB` wählen und nicht die des iot-stacks.

**Ohne Login ansehen:** Anonymer Lesezugriff ist in `~/iot-stack/docker-compose.override.yml` eingestellt (`GF_AUTH_ANONYMOUS_*`, Rolle Viewer). Aktiv wird er mit `cd ~/iot-stack && sudo docker compose up -d grafana`. Er gilt für die ganze Grafana-Organisation, also auch für die iot-Dashboards; Port 3000 deshalb nicht ins Internet freigeben. Öffentliche Dashboards (Teilen → Extern) taugen hier nicht: Grafana wertet dabei keine Variablen aus, die Filter der HVV-Dashboards und die Datenquellenvariable würden fehlschlagen (HTTP 400/500, geprüft). Der Login mit Benutzer und Passwort funktioniert weiter, auch für Änderungen.

Per API geht dasselbe mit einem Service-Account-Token (Rolle Admin): `POST /api/datasources` mit den Werten oben, danach `POST /api/dashboards/db` mit dem Dashboard-JSON. Der Token gehört nur in die git-ignorierte `.env` (`GRAFANA_URL`, `GRAFANA_TOKEN`, `INFLUX_READ_TOKEN`).

Das Pünktlichkeits-Dashboard hat oben die Filter *Linie* (S5, S7, X30, RE5, 234, 4), *Richtung* (z. B. Neugraben oder Stade), *Station*, *Art*, *Von* und die Verspätungsschwelle. Die Filter hängen voneinander ab: Wer eine Linie wählt, sieht bei den übrigen nur noch passende Werte. Neben Pünktlichkeit, Ø Verspätung, Ausfallquote und Fahrten zeigt es den Echtzeit-Anteil und eine Tabelle mit Kennzahlen je Linie, Station und Richtung. *Letzte Verspätungen* enthält die **Zug-ID** (GTI-`serviceId`, je Fahrt eindeutig und an jeder Station dieselbe) und die planmäßige Abfahrt. Der Abschnitt **Gründe** darunter zeigt, was die GTI über Ursachen weiß (siehe „Grund der Verspätung“): den Anteil verspäteter Fahrten mit Hinweis, die Zahl aktiver ungeplanter und geplanter Störungsmeldungen, Tabellen mit Balkenzellen für die Abfahrtshinweise nach Typ und die Störungsmeldungen nach Grund (dieses Grafana hat kein Balkendiagramm-Plugin) sowie zwei Tabellen (*Fahrten mit Hinweis*, *Störungsmeldungen der Linien*). Er folgt den Filtern *Linie*, *Station*, *Richtung*, *Art* und *Von*; die Störungsmeldungen kennen nur die Linie und hängen deshalb nur an *Linie*.

Das Dashboard **Zuglauf Stade – Hamburg** (Filter *Linie* und *Richtung*) zeigt für RE5 und S5 mit allen Halten:

- *Züge unterwegs*: je Zug Position (Fortschritt, aktueller Abschnitt, nächster Halt mit Ankunftszeit) und Verspätung. Die Position ist aus den Abschnittszeiten berechnet, es gibt keine GPS-Daten.
- *Bildfahrplan*: Zeit waagerecht, Halt senkrecht, eine Linie je Zug.
- *Verspätung entlang der Strecke*: je Zug die Verspätung an jedem Halt.
- *Verspätung je Zug und Halt*: Tabelle mit eingefärbten Zellen, Zeile von links nach rechts lesen.

## Wie gemessen wird

- Alle 60 s wird `departureList` je Messpunkt abgefragt (9 Aufrufe nacheinander, gruppiert nach Haltestelle und Verkehrsmittel). Danach folgen zwei `getVehicleMap`-Aufrufe (`R_BAHN`, `S_BAHN`) für den Zuglauf und ein weiterer `getVehicleMap`-Aufruf für das ganze S- und U-Bahn-Netz. Die Strecken stehen fest im Code (`ROUTES` in `hvv_gti/gemeinsam/config.py`, mit GTI-IDs), nicht in der `.env`.
- Ein Ereignis ist eine Zeile `hvv_stop_event`: Tags `route` (Linie, z. B. `S5`), `line` (genauer, z. B. `S7-SEV`), `station`, `kind` (`departure`/`arrival`), `direction` (Fahrtrichtung der Strecke, z. B. `Neugraben`), `destination` (Ziel laut GTI), `origin`; Felder `delay_s`, `cancelled`, `extra`, `service_id`. Der **Zeitstempel ist die planmäßige Zeit**. Dasselbe Ereignis wird bei jeder Abfrage erneut geschrieben und überschreibt sich damit: gespeichert bleibt **die zuletzt gemeldete Verspätung vor der Fahrt**.
- **Fehlende Echtzeit:** Meldet die GTI für eine Abfahrt keine Verspätung (`delay` fehlt, das kann bei Bussen vorkommen), fehlt auch das Feld `delay_s`. Solche Fahrten zählen weder als pünktlich noch als verspätet. Das Dashboard weist dafür den **Echtzeit-Anteil** aus. Ausfälle bekommen `delay_s=0`.
- **Pünktlich** heißt Verspätung unter der Schwelle (Standard 3 Minuten, im Dashboard wählbar). Ausfälle zählen nicht als verspätet, sondern werden getrennt als Ausfallquote ausgewiesen.
- Es gibt keine Historie vor der Inbetriebnahme, die Daten wachsen ab dem ersten Start.

### Alle S- und U-Bahn-Linien

Je Zyklus fragt der Collector mit **einem** `getVehicleMap`-Aufruf (`vehicleTypes` = `S_BAHN`, `U_BAHN`, Rechteck um Hamburg, `NETWORK` in `hvv_gti/gemeinsam/config.py`) das ganze Netz ab, statt Abfahrten für jede der rund 150 Stationen einzeln zu holen. Daraus entsteht je Halt der nächsten 5 Minuten (`horizon_s`) eine Zeile `hvv_network_stop`:

- Tags `mode` (`S`/`U`), `line` (z. B. `S1`, `U3`), `station`, `kind` (`departure`/`arrival`), `direction` (Fahrtrichtung der Linie). Es gibt bewusst keinen Tag je Fahrt, damit die Zahl der Reihen begrenzt bleibt.
- Felder `delay_s` (Verspätung in Sekunden, die GTI meldet ganze Minuten; fehlt ohne Echtzeitwert) und `actual` (tatsächliche Zeit als Epoche).
- Der Zeitstempel ist die planmäßige Zeit, auf die Minute abgerundet: derselbe Halt überschreibt sich bei jedem Zyklus, und die zuletzt gemeldete Verspätung vor der Durchfahrt bleibt stehen. Bereits passierte Halte werden nicht mehr geschrieben.
- Die GTI kappt manche Fahrten (z. B. S5 Richtung Stade endet bei Dollern). Einen Ankunftshalt gibt es deshalb nur, wenn das letzte Segment `isLast` ist; sonst würde ein Zwischenhalt als Endstation erscheinen. Dieselbe Fahrt kann unter zwei `journeyID` auftauchen; mit dem Zeitstempel als Schlüssel zählt sie trotzdem nur einmal.
- Die Messung ist getrennt von `hvv_stop_event` (S5, S7, X30, RE5, 234), damit deren Auswertung unverändert bleibt. Ausfälle liefert `getVehicleMap` nicht, das Dashboard *HVV Netz: S- und U-Bahn* zeigt daher nur Verspätungen.
- Ist der Aufruf für den Account gesperrt (HTTP 403), merkt sich der Collector das und überspringt ihn; `NETWORK = None` in der Konfiguration schaltet ihn ab.

### API-Nutzung (Anfragen pro Sekunde)

Der GTI-Client merkt sich jeden Aufruf (Endpunkt, Startzeit, Latenz, Antwortgröße, Status), und der Collector schreibt sie mit den übrigen Punkten als `hvv_api_request` (Tags `endpoint`, `status`; Felder `latency_ms`, `bytes`). Fehlgeschlagene Aufrufe zählen mit; bei einem Influx-Ausfall bleiben die Punkte (bis 5000) für den nächsten Zyklus erhalten. Das Dashboard *HVV API-Nutzung* teilt die Zahl der Punkte je Fenster (1 min bis 1 h, wählbar) durch die Fensterlänge und zeigt dazu Anteil am Limit, Latenz, Fehlerquote und eine Tabelle je Endpunkt.

Erwartet werden rund 0,12 Anfragen pro Sekunde: etwa 13 Aufrufe je Zyklus (9 `departureList`, 4 `getVehicleMap`, alle 5 Zyklen `getAnnouncements`) brauchen bei ~3 s Latenz etwa 40 s, dazu kommen 60 s Pause. Das Limit der GTI liegt bei 1 pro Sekunde im Schnitt. Eine Anfrage pro Zyklus mehr sind etwa 0,01 mehr.

### Grund der Verspätung

Die GTI nennt **keinen Verspätungsgrund je Fahrt**. `departureList` hat nur `delay`, `cancelled` und `extra`. Was es gibt, sind zwei grobe Quellen, die der Collector beide mitschreibt:

- **Hinweise an der Abfahrt** (`attributes` in `departureList`): Freitext und Typ, aber nur in wenigen Fällen, z. B. „Prognose ungenau - Fahrzeug im Stau“ (`TRAFFIC_JAM`). Laut Handbuch sind die Typen `TRAFFIC_JAM`, `TECHNICAL_PROBLEM`, `DISPOSITIVE_ACTION` (z. B. Warten auf Anschluss) und `MISSING_UPDATE`; live kam zusätzlich `REALTIME` vor. Sie landen als Felder `reason_types` (kommagetrennt) und `reason_text` im jeweiligen `hvv_stop_event`. Reine Linieninfos (Typ nur `NORMAL`) werden nicht gespeichert. Es sind Felder und keine Tags, damit eine Abfahrt, die erst später einen Hinweis bekommt, nicht als zweite Serie doppelt zählt. Verschwindet ein Hinweis wieder, bleibt der zuletzt geschriebene stehen (Felder werden nur überschrieben, nicht gelöscht).
- **Störungsmeldungen** (`getAnnouncements`, alle 5 Minuten, `HVV_ANNOUNCEMENT_INTERVAL`, `0` schaltet ab): Pro gerade gültiger Meldung und betroffener Linie (nur S5, S7, X30, RE5, 234) eine Zeile `hvv_announcement` zum Abfragezeitpunkt. Tags `line`, `reason` (GTI-Ursache wie `ROADWORKS`, `ACCIDENT`, `VEHICLE_ON_THE_LINE`, `STAFF_ABSENCE`, `SERVICE_FAILURE`, `POLICE_REQUEST` ...), `planned` (`true` = geplant, `false` = ungeplant), `announcement_id`; Felder `summary`, `version`. Die Meldung gilt für die Linie, nicht für einen einzelnen Zug: der Zusammenhang mit einer Verspätung ist nur zeitlich. Ungeplante Ursachen findet man mit `planned=false`; die meisten Meldungen sind Baustellen und Aufzüge (`ROADWORKS`, `UNDEFINED_PROBLEM`).

`python -m hvv_gti departures ...` zeigt Hinweise der Abfahrten in eckigen Klammern.

Im Pünktlichkeits-Dashboard stehen beide Quellen im Abschnitt *Gründe*. Die Panels bleiben leer, bis der Collector mit dem neuen Stand läuft (`sudo docker compose up -d --build`); „aktiv“ heißt, die Meldung wurde in den letzten 11 Minuten abgefragt, *Erstmals gesehen* ist der Beginn der Erfassung und nicht der der Störung.

### Strecken

Stand 20.10.2026 (live gemessen). Messpunkt ist immer die Abfahrt an der genannten Haltestelle. Ankunftstafeln sind für den Account gesperrt, die Verspätung am Streckenende lässt sich also nicht direkt messen.

| Linie, Richtung (Tags `route`, `direction`) | Messpunkt | Hinweis |
| --- | --- | --- |
| S5, Richtung Neugraben | Abfahrt Stade | am Start meist nahe 0 |
| S5, Richtung Stade | Abfahrt Neugraben Richtung Stade/Buxtehude | enthält näherungsweise die Verspätung, mit der der Zug aus Stade ankam (Wendezeit nicht herausgerechnet) |
| S5, Richtung Elbgaustraße | Abfahrt Neugraben und Hauptbahnhof | die S5 fährt geteilt, es gibt keinen durchgehenden Zug Stade–Hbf |
| S5, Richtung Neugraben | Abfahrt Hauptbahnhof Richtung Neugraben | |
| S7, Richtung Aumühle | Abfahrt Bergedorf | die S7 fährt derzeit nur Bergedorf–Aumühle |
| S7, Richtung Hamburg | Abfahrt Bergedorf, Linie `S7` (Zug) und `S7-SEV` (Ersatzbus nach Berliner Tor) | Züge Richtung Hamburg gibt es derzeit nicht, der Ersatzbus trägt dieselbe Strecke |
| X30, Richtung Harburg | Abfahrt Bergedorf | |
| X30, Richtung Bergedorf | Abfahrt Harburg Rathaus | |
| 234, Richtung Leuschnerstraße | Abfahrt Bergedorf (alle Fahrten der Linie 234, auch die Kurzfahrten nach S Nettelnburg) | „Leuschnerstraße“ ist in der GTI nur eine Adresse. Die Route von Bergedorf führt mit der 234 bis Lohbrügger Weg und dann 3 Minuten zu Fuß. Die 234 meldet derzeit keine Echtzeit, zählt also über den Echtzeit-Anteil statt über die Pünktlichkeit |
| 4, Richtung Überseequartier | Abfahrt Rathausmarkt Richtung Osakaallee (Überseequartier) | Hochbahn-Linie 4 (Eidelstedt – Eimsbüttel – Dammtor – Jungfernstieg – Überseequartier). Messpunkt in der Linienmitte, anderer Punkt: `RATHAUSMARKT` in `hvv_gti/gemeinsam/config.py` ersetzen |
| 4, Richtung Eidelstedt | Abfahrt Rathausmarkt Richtung Wildacker oder Langenfelder Damm (Kurzfahrt) | |
| RE5, Richtung Hamburg | Abfahrt Stade Richtung Hamburg (Ziel Hamburg Hbf oder Hamburg-Harburg) | die Züge beginnen in Cuxhaven, die Verspätung enthält also den Abschnitt Cuxhaven–Stade |
| RE5, Richtung Cuxhaven | Abfahrt Stade Richtung Cuxhaven | |

Ändert sich der Fahrplan (Ende der Bauarbeiten), taucht der Verkehr an den Messpunkten mit einem anderen Ziel auf. Der Collector schreibt ihn dann unter der Linie mit dem GTI-Ziel als `direction` und warnt einmal im Log. Dann `ROUTES` anpassen. Bei vollen Abfragelisten (`total >= max_list`) warnt er ebenfalls.

## Verspätungskarte (`/delay.html`)

Heatmap des S- und U-Bahn-Netzes: Abschnitte, auf denen Züge im Schnitt Zeit aufholen (grün) oder verlieren (rot). Auswahl nach Zeitraum, Tagesart (Mo–Fr, Sa, So/Feiertag), Tageszeit, Verkehrsmittel und Linie; Klick auf einen Abschnitt zeigt Mittelwert, Fehlerbereich, Anteil der Fahrten mit ±1 min und die Aufteilung nach Linie. Beide Fahrtrichtungen liegen nebeneinander (rechts gefahren).

* **Rechenweg** (`hvv_gti/planer/flow.py`): `hvv_network_stop` hat keine Fahrt-ID. Die Fahrten werden über die geplanten Abstände der Abfahrten zwischen aufeinanderfolgenden Halten einer (Linie, Richtung) wieder verbunden; Wert = Verspätung in B minus Verspätung in A, gemittelt. Die Abstände stammen aus getVehicleMap (`map/seed/flow-edges.json` als Startdatei, `data/flow/edges.json` wächst im Betrieb, stündlich 1 Aufruf).
* **Grenzen:** ganze Minuten (Mittelwerte über tausende Fahrten sind trotzdem auf Sekunden genau), in B zählt die Abfahrt (Haltezeit steckt im Abschnitt), am Endhalt die Ankunft, U3 (Ringlinie, gleiches Richtungsschild in beiden Richtungen) ist ungenauer, Ausfälle und Fahrten ohne Echtzeit fehlen.
* **Betrieb:** Dienst `hvv-flow` (`python -m hvv_gti flow`, alle 30 min) schreibt Tagesdateien nach `data/flow/YYYY-MM-DD.json`; `hvv-map` liest nur diese Dateien (`/api/flow`, `/api/flow/shape`, `/api/flow/info`). Auf der zweiten Maschine mit TimescaleDB derselbe Befehl, die Messzeilen kommen über `TimescaleReader.stop_rows`. Start: `sudo docker compose up -d --build hvv-flow hvv-map`; die ersten Läufe rechnen die bis zu 60 letzten Tage nach (ca. 3 s je Tag).

## Live-Karte

Kurz: machbar, aber ohne GPS, nur mit berechneten Positionen auf Minutenniveau. Details, Varianten und Messplan in [docs/live-map-evaluation.md](docs/live-map-evaluation.md). Zum Messen gegen die echte API:

```bash
python3 -m hvv_gti probe-vehicles --types S_BAHN --line S5
```

## Routenplaner auf einer zweiten Maschine (TimescaleDB)

Der Pi bleibt unverändert (Collector, InfluxDB, Grafana). Zusätzlich kann der Routenplaner mit den 3D-Bahnhöfen auf einer zweiten Maschine mit **TimescaleDB**
statt InfluxDB laufen, ohne Grafana. Die Maschinen sprechen **nie direkt miteinander**: der Collector schreibt Line-Protocol-Dateien (`HVV_SINKS=spool`, Spool in `data/spool`),
der Shipper (`docker compose --profile ship up -d hvv-shipper`) lädt sie alle 6 h als Paket in ein privates GitHub-Release (`data-YYYY-MM`), der Importer
der neuen Maschine (`python -m hvv_gti import-github`) liest sie ein. Die Historie kommt einmalig mit `python -m hvv_gti export-history` (Release `data-history`),
Kartenkacheln, gelernte Gleise und Logos mit `push-assets`/`pull-assets` (Release `assets-map`).

* `hvv_gti/planer/tsdb.py`: Tabellen (Hypertabellen, Kompression ab 45 Tagen), Einlesen per COPY + Upsert (gleicher Punkt überschreibt: Historie und Live-Daten dürfen
  sich überlappen) und `TimescaleReader`, den der Routenplaner statt des Influx-Lesers nutzt, sobald `HVV_DB_URL` gesetzt ist.
* `deploy/newhost/`: Compose für die neue Maschine (Datenbank mit Nur-Lese-Rolle, Importer, Planer, Cloudflare-Tunnel) und
  **`MIGRATION.md`** mit allen Schritten, Prüfungen, Sicherung und Rückweg.
* **Admin-Dashboard unter `<PUBLIC_URL>/admin/`** (Grafana, Benutzer `admin`, Passwort `GRAFANA_ADMIN_PASSWORD` in `deploy/newhost/.env`): Eine Weiche
  (`hvv-proxy`, Caddy, `deploy/newhost/Caddyfile`) nimmt auf `127.0.0.1:8090` den Tunnel an und leitet `/admin/` an Grafana, alles andere an den Planer. Das Dashboard
  (`grafana/admin/hvv-admin.json`) zeigt Seitenaufrufe, Routensuchen, die GTI-Aufrufe von Planer und Sammler, die häufigsten Strecken, Starts, Ziele und Umstiege und
  eine Heatmap der Haltestellen. Die Zahlen schreibt `hvv_gti/planer/webstats.py` minütlich mit der Rolle `hvv_web` in `web_views`, `web_gti`, `web_routes` und
  `web_stops`: **anonym**, nur Zähler je Stunde bzw. Tag, ohne IP, Kennung, Adresse oder Standort (statt der gesuchten Adresse zählt die erste bzw. letzte Haltestelle
  der besten Verbindung), Löschung nach 365 Tagen.
* Tests gegen eine echte TimescaleDB: `sudo docker compose --profile dbtest up -d hvv-dbtest`, dann die Tests im Container mit `HVV_TEST_DB` laufen lassen
  (ohne die Variable werden sie übersprungen).

## Bahnhöfe in 3D (Prototyp)

`/station.html` zeigt große Umsteigebahnhöfe als 3D-Modell (three.js, `map/static/station.js` und `stationgeo.js`, three.js liegt unter
`map/static/vendor/three/`): je Ebene eine Höhe, Bahnsteige nach Verkehrsmittel gefärbt (S grün, U blau, Regional/Fern rot) mit gelber Kante, Gänge,
Räume, echte Treppenstufen, Rolltreppen, Aufzüge und Gleise mit Schotter, Schwellen und Schienen. S-Bahn-Züge (`/models/et490.glb`, ET 490) fahren
am Bahnsteig ein, halten und fahren aus.

Für das Handy gebaut: Der Umsteigeweg ist ein blaues Band mit Pfeilen, das auch durch Böden hindurch sichtbar bleibt und mit dem Kameraabstand
mitwächst; Ebenen außerhalb der Route sind fast durchsichtig; Start (grün) und Ziel (rot) sind Leuchtsäulen mit Marke. Der Rundgang (`Rundgang ▶`)
fliegt hinter einem Wanderer her, ein Banner oben nennt jeden Abschnitt groß (gehen, Treppe, Rolltreppe, Aufzug mit Ebenen), ein Tipp auf einen
Schritt in der Liste fährt die Kamera dorthin. Ebene wählen blendet die übrigen gedimmt ein, der Regler zieht die Ebenen auseinander. Schatten
gibt es nur am Rechner (`?shadows=0` schaltet sie ab), `?still` stoppt jede Animation (Screenshots).

Das Zugmodell ist ein Sketchfab-Download (91 MB, ca. 2 Mio. Dreiecke, ein Material, keine Texturen) und wurde mit `gltf-transform` verkleinert
(Vertices ohne Normalen verschweißt, `meshoptimizer` auf ca. 3 % vereinfacht, quantisiert, Meshopt-komprimiert: 2 MB, ca. 220 000 Dreiecke);
die Farben (Fahrwerk dunkel, Dach hellgrau, Hülle rot) setzt `station.js` je Vertex nach Höhe und Normale. `map/seed/models/` steht in `.gitignore`:
die Lizenz des Modells ist ungeklärt, es gehört nicht in ein öffentliches Repo (nur `et490*.glb` ist ausgenommen).

Alles andere an Modellen ist selbst gebaut: `node scripts/build_models.mjs` (ohne Abhängigkeiten) schreibt Bäume (Laub und Nadel, je eine Nah- und eine
Fernstufe), Laterne, Bank und Ampel als glTF nach `map/seed/models/`. Die Teile sind in Metern gebaut, stehen auf y = 0 und tragen je Rolle ein Material
(`bark`, `foliage`, `metal`, `wood`, `glow`, …); Farben und Licht setzt `stationgeo.js`, Bäume werden je Instanz getönt, die Fernstufe gilt ab 140 m
von der Bahnhofsmitte (am Handy ab 90 m). Test: `node --test tests/js/models.test.js`. Brücken, Joche und Dächer entstehen dagegen aus den
OSM-Daten, nicht aus Modellen.

Die Daten kommen aus OpenStreetMap (Overpass), nicht aus der GTI: `python3 scripts/build_stations.py [--offline] [id ...]` baut
`map/seed/stations/<id>.json` (Bahnhöfe stehen in `STATIONS` im Skript; Rohdaten liegen in `map/data/osm-cache/`). `hvv_gti/planer/stationmap.py`
klassifiziert die Elemente, baut einen ebenenbewussten Fußwegegraphen (OSM-Knoten + Ebene; Ebenen verbindet nur eine Treppe, Rolltreppe oder ein
Aufzug) und rechnet mit Dijkstra den Weg zwischen allen Bahnsteigen. `src` am Weg sagt, ob er berechnet (`graph`) oder nur aus der Luftlinie
geschätzt (`estimated`) ist. Wie gut ein Bahnhof wird, hängt an OSM: fehlende Bahnsteige, Treppen oder Aufzüge sind Lücken im Modell.
`scripts/preview_station.py` zeichnet ein Modell ohne Browser als PNG zur Kontrolle der Daten.

Tunnel und offene Strecke sind getrennt: `hvv_gti/planer/stationmap.py` setzt an jedem Gleis `tn`=1 nur nach dem OSM-Tag `tunnel` (`yes`, `culvert`).
`level` und `layer` sagen das nicht: die Fernbahn im Hauptbahnhof hat `level=-1` ohne Tunnel, sie liegt im Einschnitt unter der Straße. Tunnel
bekommen eine durchscheinende Röhre und dunkleren Schotter und liegen unter der geschlossenen Bodenplatte; über offenen Gleisen unter
Straßenhöhe (und ihren Bahnsteigen) schneidet die Platte einen Graben mit Wänden aus (Raster, 6 m). Außerhalb des Ausschnitts zeigt
`rails` in der `.ctx.json` (aus `scripts/build_stations.py`, Rand 0,004° Nord/Süd und 0,0075° Ost/West) das Bahnnetz: Tunnel als blaues Band in
ihrer Tiefe (durch den Boden sichtbar), offene Strecke grau auf dem Boden.

Hochbahn und Brücken: Gleise in der Luft (nicht im Tunnel, mindestens 1,5 m über dem Boden) bekommen einen Träger mit Brüstung und alle 15 m
(Viadukt, `bridge=viaduct`: 11 m, tieferer Träger) ein Joch aus Querbalken und zwei Stützen; parallele Gleise teilen sich die Joche. Mit `embankment=yes` entsteht
stattdessen ein Damm, Bahnsteige in der Luft stehen auf Stützen im 9-m-Raster, Fußgängerbrücken (`bridge=yes`) haben Träger und Geländer, Straßenbrücken
Träger und Brüstung. `hvv_gti/planer/stationmap.py` setzt dafür `br` (1 Brücke, 2 Viadukt) und `em` (Damm) an Gleisen, Wegen und Bahnsteigen. Die Höhe folgt
`level`/`layer` mal Ebenenabstand, nicht der echten Brückenhöhe.

Die Umgebung ist ein Diorama: eine Bodenplatte (Ebene 0) mit Straßen (Gehweg, Fahrbahn, Fahrstreifenlinien nach `lanes`, Pfeile nach `turn:lanes` am Wegende),
Radfahrstreifen und Radwegen (rot; `cycleway=lane|track`, eigene `highway=cycleway`), Gebäuden in ihrer Höhe mit Fenstern (nachts leuchtend) und Dachformen
nach `roof:shape` (Sattel, Walm, Pult, Pyramide, Kuppel, Tonne; ohne Tag, aber mit `roof:levels`, ein Satteldach; nur bei ungefähr rechteckigem Grundriss,
sonst flach), Bäumen als Instanzen (OSM-Bäume, Laub und Nadel, plus ein lockerer Bestand in Waldflächen),
Straßenmöbel aus OSM-Punkten (Laternen, Bänke, Ampeln, Zebrastreifen), Grünflächen und Wasser. `Umgebung` zeigt sie voll,
gedämpft (Boden weg, Untergrund frei; Vorgabe, wenn die Route unter die Erde führt) oder aus. Sie kommt aus `hvv_gti/planer/stationctx.py`
(`map/seed/stations/<id>.ctx.json`), die Beschriftung sind HTML-Marken über der Szene; dunkel/hell folgt dem System.

Stand: Hauptbahnhof (110 Wege, alle berechnet), Berliner Tor (12 berechnet, 8 geschätzt), Altona (30), Landungsbrücken (6), Jungfernstieg (2, Bahnsteige ohne
Gleisnummern); Barmbek, Ohlsdorf und Dammtor sind gebaut, stehen aber nicht in der Auswahl (OSM hat dort keine zwei verwertbaren Bahnsteige). Getestet mit Headless-Chromium (Software-WebGL), Screenshots dunkel/hell und im
Handy-Format; Flüssigkeit auf echten Geräten ist unbekannt (Szene mit 150 000 bis 900 000 Dreiecken, davon bis zu 220 000 je Zug). Züge fahren nur auf S-Bahn-Gleisen
(das Modell ist eine S-Bahn), U-Bahn und Fernverkehr haben keine Fahrzeuge.

## Nutzungsbedingungen

Die GTI-Daten sind für kostenlose Fahrgastinformation freigegeben, ein Link zu hvv.de gehört dazu (steht im Hinweis-Panel des Dashboards). Mehr als im Schnitt 1 Aufruf pro Sekunde führt zu einer vorübergehenden Sperre; `HVV_MIN_REQUEST_INTERVAL` erzwingt den Abstand. Bedingungen bitte selbst gegenlesen, bevor etwas öffentlich gezeigt wird.

## Was geprüft wurde und was nicht

Geprüft:

- 118 Unit- und Integrationstests (HMAC-Signatur gegen RFC-2202-Vektor, Umlaute im Body, Teilausfälle, Influx-Fehler, CLI, Zuglauf-Berechnung).
- Line Protocol und Schreibpfad gegen eine echte InfluxDB 2.9.1, Idempotenz durch Überschreiben.
- Alle Dashboard-Abfragen gegen echtes Grafana 13.2.2 und InfluxDB, Ergebnisse stimmen mit einer Handrechnung überein (Schwellen 3 und 6 Minuten, mehrere Filter, Strecken mit und ohne Echtzeitwerte). Die Testdaten wurden danach wieder gelöscht.
- Echter Lauf gegen die GTI und die InfluxDB am 20.10.2026 (`collect --once`): 215 Datenpunkte, davon Abfahrten mit den neuen Tags und Zuglauf-Punkte für 4 RE5- und 18 S5-Fahrten. `journeyID` blieb über Abrufe im Abstand von 2 Minuten stabil. Die Einheit von `realtimeDelay` (Minuten) und der Zeitbezug der Segmente (enthalten die Verspätung) wurden gegen die Abfahrtstafel geprüft (siehe `docs/live-map-evaluation.md`).
- Beide Dashboards sind im echten Grafana (13.2.2, 20.10.2026) importiert; alle Panel- und Variablenabfragen laufen über `/api/ds/query` ohne Fehler und liefern Werte. Dabei fiel auf, dass `map` mit nur `_value` bei lauter Nullen leer zurückgibt (Pünktlichkeit und Ausfallquote zeigten dann „No data“ statt 0 %); die Abfragen behalten jetzt `_time`.
- Netz- und API-Nutzungs-Dashboard (28.10.2026): alle Panel-Abfragen laufen über `/api/ds/query` mit Probe-Messungen (`*_probe`, danach gelöscht) und auf dem echten Bucket ohne Fehler; beide sind in Grafana importiert. Ein `collect --dry-run --once` gegen die echte GTI lieferte nachts 12 Fahrten und 18 Halte des Netzes.

Nicht geprüft:

- Ankünfte sind mit dem vorhandenen Account nicht erlaubt (HTTP 403). In `getVehicleMap` fehlt für die S5 der Abschnitt Stade – Dollern; die Karte ergänzt ihn aus dem Fahrplan (`hvv_gti/planer/extensions.py`), die Messreihen enthalten dort weiterhin nichts (siehe `docs/live-map-evaluation.md`).
- Die Messungen `hvv_network_stop` und `hvv_api_request` enthalten erst Daten, wenn der Container mit dem neuen Stand läuft; die Last bei vollem Tagesverkehr (viele Fahrten je Aufruf) ist noch nicht gemessen.
- Darstellung der Panels im Browser (kein Browser vorhanden). Importiert und abgefragt wurde über die Grafana-API. Besonders unsicher: die Stationsnamen statt Zahlen auf den Achsen von *Bildfahrplan* und *Verspätung entlang der Strecke* (Wertzuordnung); die Tabellen *Züge unterwegs* und *Verspätung je Zug und Halt* sind davon unabhängig lesbar.

## Entwicklung

```bash
python3 -m unittest discover -s tests -t .
```

## Karte auf einem zweiten Host (nur Live-Karte, ohne Datenbank)

`serve-map` braucht nur `HVV_GTI_USER` und `HVV_GTI_PASSWORD` in der `.env` (`INFLUX_*` leer lassen: die Karte und der Routenplaner laufen dann ohne Pünktlichkeits- und Ausfallprozente). Der Collector bleibt dort, wo die InfluxDB läuft, damit die GTI nur einmal abgefragt wird.

```bash
git clone -b dev https://github.com/OCISLY-ds/hvv-gti.git /opt/hvv-gti && cd /opt/hvv-gti
mkdir -p data map/data                      # als Benutzer mit UID 1000, sonst legt Docker sie als root an
cp .env.example .env && chmod 600 .env      # HVV_GTI_USER und HVV_GTI_PASSWORD eintragen
docker compose up -d --build hvv-map        # Test auf Port 8090: curl -I http://localhost:8090
cp deploy/docker-compose.override.flo-mc.yml docker-compose.override.yml   # Port 8100
docker compose up -d hvv-map
```

Ein frischer Host braucht nichts vom ersten Host: Beim Start ohne `map/data/tracks.json` lernt der Server die Gleise aus dem Fenster von ±90 Minuten um jetzt (die Fahrzeugkarte der HVV liefert nur diesen Bereich; rund 1000 Abschnitte in etwa 10 Sekunden, `--learn-span 0` schaltet das ab) und holt die Linienlogos samt Linienfarben im Hintergrund nach. Seltene Linien (Nachtverkehr, Wochenende, Umland) kommen mit der Zeit dazu. Die Signalpositionen liegen als Startdatei in `map/seed/signals.json` (© OpenStreetMap-Mitwirkende, ODbL); eine eigene `map/data/signals.json` (`scripts/fetch_signals.py`) hat Vorrang. Ohne `hamburg.pmtiles` zeigt die Karte einen dunklen OpenFreeMap-Hintergrund.

Selbstaktualisierung per Cron (`*/5 * * * * /opt/hvv-gti/deploy/pull-and-build.sh`): holt den Branch und baut `hvv-map` nur bei neuen Commits neu. Abfahrten, Routen und Stationssuche sind je Client-IP auf 60 Anfragen pro Minute begrenzt (`serve-map --planner-rate`, hinter einem Proxy gilt `X-Forwarded-For`), damit die Karte bei öffentlichem Zugang das gemeinsame GTI-Konto nicht aufbraucht.


**Ausfall-Erfassung für alle RE/RB, U-/S-Bahnen und viele Buslinien (`hvv_gti/sammler/sweep.py`):** Die Netzabfrage (`getVehicleMap`) kennt keine Ausfälle, nur Abfahrtstafeln (`cancelled`). Deshalb fragt der Collector zusätzlich reihum die Tafeln von 35 Knoten ab (`SWEEP` in `config.py`: Hauptbahnhof, Harburg, Altona, Bergedorf, Dammtor, Elmshorn, Rathaus, Jungfernstieg, Berliner Tor, Barmbek und 25 Bus-Knoten, am 16.11.2026 gemessen rund 190 gleichzeitig verkehrende Buslinien), `HVV_SWEEP_PER_CYCLE` (12) Knoten je Zyklus, ein Aufruf je Knoten. Die Werte stehen in der Messung `hvv_sweep_event` (Schema wie `hvv_stop_event`, aber getrennt, damit die Dashboard-Variable `route` nicht mit hunderten Linien volläuft); der Routenplaner liest Ausfälle aus beiden Messungen. Die GTI kennt über 1400 Buslinien (viele Schul-, Ruf- und Ersatzlinien), alle lassen sich mit Abfahrtstafeln nicht erfassen. **Aufruflimit:** `HVV_MIN_REQUEST_INTERVAL` wird nie unter 1,26 s gesetzt (höchstens 0,8 Aufrufe/s, hart im Client); mit 23 Aufrufen je Zyklus liegt die Gesamtrate bei etwa 0,2 Aufrufen/s. Test: `tests/test_sweep.py`.

**HTTPS für den Routenplaner (`hvv-proxy`, Traefik):** Der Planer ist von außen unter `https://hvv-api.duckdns.org:12035` erreichbar (der externe Port 12035 wurde von der Fritzbox vergeben, intern zeigt die Freigabe auf Pi-Port 12140) (nötig für den Standort-Knopf). Die Fritzbox gibt nur die externen Ports 12140–12159 frei, deshalb holt Traefik das Let's-Encrypt-Zertifikat per DNS-01 über DuckDNS (`DUCKDNS_TOKEN` in `.env`, kein offener Port nötig) und erneuert es selbst. Die Eintrittspunkte `:80`, `:443`, `:12140` und `:12141` sprechen alle TLS, damit es egal ist, auf welchen Pi-Port die Fritzbox 12140/12141 weiterleitet. **In der Fritzbox muss die Freigabe auf Pi-Port 12140 (oder 12141) zeigen, , nicht auf 3000/8090: diese Ports sind unverschlüsseltes Grafana und der Planer ohne TLS. Konfiguration: `deploy/traefik/`, Zertifikatsspeicher `data/traefik/acme.json`. Veröffentlicht wird nur der Planer (`127.0.0.1:8090`). Für Tests auf die Staging-CA von Let's Encrypt kann `caServer: https://acme-staging-v02.api.letsencrypt.org/directory` unter `certificatesResolvers.duckdns.acme` ergänzt werden (und `acme.json` leeren).

# Werkzeugkasten

Persönliche Web-App fürs iPhone. Wird über Safari → Teilen → „Zum Home-Bildschirm“ installiert
und läuft danach offline. Alle Daten bleiben auf dem Gerät.

## Werkzeuge

### 📖 Fraktur-Scanner
- Buchseiten fotografieren (oder aus der Fotomediathek wählen)
- Seite wird automatisch erkannt, entzerrt und für die Texterkennung aufbereitet
- Gewölbte Seiten werden entkrümmt (Zeilen werden verfolgt und gerade gezogen), Schriftgrößen angeglichen
- Texterkennung offline mit Tesseract (Modell `deu_latf`, Fraktur)
- Zweispaltige Seiten (z. B. Kochbücher mit Zutaten links) werden abschnittsweise gelesen
- Umwandlung in moderne Schrift: ſ → s, ch/ck-Ligaturen, Silbentrennung am Zeilenende
- Wörterbuch-Korrektur typischer Fraktur-Verwechslungen (Z/H, S/F, t/g, d/ck …), Bruchzahlen (½, ¼, ⅛)
- Unsicher erkannte und unbekannte Wörter werden gelb markiert
- Lernt pro Buch aus Korrekturen: feste Ersetzungen, Wörter des Buchs, typische Verwechslungen (Liste im Buchmenü)
- Seiten in der Liste nach links wischen zum Löschen (mit „Rückgängig“)
- Serienmodus: Kamera bleibt in der App offen, grüner Rahmen zeigt die erkannte Seite – auslösen, umblättern, auslösen
- Doppelseite: aufgeschlagenes Buch in einem Foto, wird am Buchfalz in zwei Seiten geteilt
- Seitenbilder bleiben gespeichert (abschaltbar): beim Korrigieren wird der Bildausschnitt des Worts gezeigt
- Prüfmodus: alle unsicheren Stellen eines Buchs nacheinander durchgehen, mit „Rückgängig“
- Doppelt gescannte Seiten werden sofort gemeldet; Fortschritt „X von Y Seiten geprüft“
- Überschriften werden erkannt; Export als Word-Datei (öffnet in Pages, mit Inhaltsverzeichnis)
- Jedes Wort antippen zum Korrigieren; bestätigte Wörter grün, geänderte blau
- „Text + Seitenbild“: Seitenbild bleibt über dem Text stehen und folgt der Leseposition (auch beim Bearbeiten)
- Markierungen bleiben beim freien Bearbeiten erhalten
- Seitenbilder als 1-Bit-PNG (ca. 90 KB statt 400 KB pro Seite); ältere werden automatisch verkleinert
- Speicher freigeben: Bilder geprüfter Seiten, alle Bilder eines Buchs oder einzelner Seiten löschen (Text bleibt)
- Erinnerung an die Datensicherung mit „Jetzt sichern“ direkt auf der Startseite
- Noch ein Foto einer Seite: die App vergleicht und behält das bessere Ergebnis (auch bei doppelt gescannten Seiten)
- Seitenzahl oben und unten: allein stehend oder in der Kopf-/Fußzeile neben dem Kolumnentitel (der aus dem Text entfernt wird)
- Seitenzahl als einzelne Ziffer am Rand (Randsuche im Seitenbild, auch nachträglich); Bogensignatur („1*“) wird ignoriert
- Wörterbuch: fehlende ck/ch-Ligaturen, kurze Wortteile (Tee-, Ei-), Großbuchstaben mitten im Wort
- Bearbeiten, Suche über alle Bücher, Export an Notizen/Pages/Dateien, Datensicherung

## Aufbau

| Datei | Zweck |
|---|---|
| `index.html` | Einstiegsseite |
| `js/app.js` | Oberfläche und Navigation |
| `js/db.js` | lokale Datenbank (IndexedDB) |
| `js/image.js` | Seitenerkennung, Entzerren, Aufbereitung, Spaltenerkennung |
| `js/ocr.js` | Warteschlange für die Texterkennung |
| `js/dewarp.js` | Entkrümmung gewölbter Seiten |
| `js/spell.js` | Wörterbuch-Korrektur |
| `js/learn.js` | Lernen aus Korrekturen (pro Buch) |
| `js/docx.js` | Word-Export (.docx) mit Überschriften |
| `js/modernize.js` | Umwandlung in modernen Text |
| `data/woerter-de.txt` | Deutsche Wortliste mit Häufigkeiten, abgeleitet aus [wordfreq](https://github.com/rspeer/wordfreq) (Daten: CC BY-SA 4.0) |
| `sw.js` | Offline-Zwischenspeicher – **bei jeder Änderung `VERSION` erhöhen** |
| `vendor/tesseract/` | Tesseract.js (Apache-2.0) und Fraktur-Modell aus tessdata_fast (Apache-2.0) |

Neue Werkzeuge kommen als weitere Kachel auf der Startseite und als eigene Ansichten in `js/` dazu.

## Lokal testen

```bash
python3 -m http.server 8000
```
Dann http://localhost:8000 öffnen.

## Selbsttest-Probebild

`samples/selbsttest.png`: Anfang von Grimms „Froschkönig“ (gemeinfrei), gesetzt in der Fraktur-Schrift
UnifrakturMaguntia (© Peter Wiegel, j. 'mach' wust; SIL Open Font License 1.1).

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

## Version 1.12.0

- Die Serienkamera bereitet Fotos in einem Worker auf. Die App speichert je eine Aufnahme als wiederaufnehmbaren Zwischenstand, bevor sie daraus Seiten erstellt. Unter **Offene Aufnahmen** im Buch lassen sich unterbrochene Aufnahmen erneut zuschneiden.
- Der grüne Rahmen setzt erkennbare, über mehrere Videobilder stabile Papierkanten voraus. Bei Schatten, abgeschnittenen Ecken oder schwierigen Doppelseiten lässt sich der Zuschnitt von Hand übernehmen.
- Der Seiteneditor hat einen eigenen Scrollbereich. Die Wortkorrektur hält Eingabefeld und Aktionen getrennt vom scrollbaren Bild- und Textkontext.
- Eine **Komplettsicherung** im ZIP-Format enthält Bücher, bearbeitete Texte, Korrekturen, Einstellungen, gespeicherte Bilder und offene Rohaufnahmen. Die entpackte Sicherung enthält HTML- und TXT-Lesefassungen. Alte Werkzeugkasten-JSON-Sicherungen lassen sich weiterhin einlesen. Über das Buchmenü sind DOCX, TXT, HTML und der Druckdialog zum Sichern als PDF verfügbar.
- Der OCR-Modus **Schnell** nutzt einen Durchlauf. **Ausgewogen** wiederholt auffällige Bereiche mit einer anderen Textsegmentierung. **Qualität** probiert Wiederholungen häufiger und nutzt eine lokale Bildschwelle. Die Qualitätsmodi verwenden standardmäßig dasselbe Offline-Modell. Das Buchprofil **Fließtext** schaltet die automatische Spaltentrennung aus.
- Einstellungen können die Aufnahmedatei zusätzlich zum aufbereiteten Seitenbild aufbewahren. Alte Seiten bekommen durch das Update keine bisher fehlenden Originalfotos.

### Installation und Prüfung

Die statischen Dateien auf demselben Pfad und unter derselben Adresse wie die bestehende App veröffentlichen, wenn die lokale Datenbank weiterverwendet werden soll. Vor der ersten Nutzung der Version wichtige Bücher sichern. Wenn von einer älteren App-Version aus kein Aktualisierungshinweis erscheint, alle geöffneten Instanzen schließen und bei bestehender Internetverbindung erneut starten.

Auf dem iPhone prüfen: Kamera mindestens über mehrere Serien mit mehr als fünf Bildern, Doppelseite mit Buchfalz, „Fertig“ während der Verarbeitung, Wiederaufnahme offener Aufnahmen, Enter im Seiteneditor, Wortdialog mit sichtbarer Tastatur sowie ZIP-Export und -Import über die Dateien-App. Die App bleibt nach dem vollständigen ersten Download offline nutzbar.

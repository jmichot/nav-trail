# Trail Nav

Application web de navigation GPS pour la randonnée et le trail : importe une trace GPX et suis-la avec guidage visuel et vocal. Aucune installation, aucun build, tout tourne dans le navigateur.

## Fonctionnalités

- Import d'une trace GPX (bouton ou glisser-déposer), mémorisée pour la prochaine ouverture
- Cartes IGN Plan, IGN Photo, OpenTopoMap et OSM
- Suivi de position en temps réel avec la progression sur la trace
- Instructions de virages avec distance, et guidage vocal (synthèse vocale du navigateur)
- Alerte hors itinéraire (seuil de 40 m)
- Statistiques : km faits et restants, D+ restant, altitude
- Profil altimétrique cliquable
- Mode simulation (×1, ×5, ×20) pour tester sans bouger
- Écran maintenu allumé pendant la navigation

## Utilisation

La géolocalisation et le verrouillage d'écran exigent un contexte sécurisé (HTTPS ou `localhost`). Pour lancer en local :

```sh
python3 -m http.server 8000
```

Puis ouvre http://localhost:8000. Pour tester rapidement, importe `demo.gpx` (boucle de démo à Chamonix) et clique sur **Simuler**.

## Structure

| Fichier      | Rôle                           |
|--------------|--------------------------------|
| `index.html` | Interface                      |
| `app.js`     | Carte, parsing GPX, navigation |
| `style.css`  | Styles                         |
| `demo.gpx`   | Trace de démonstration         |

## Technologies

JavaScript sans framework et [Leaflet](https://leafletjs.com/) 1.9.4, chargé depuis unpkg. Les tuiles viennent de l'IGN Géoportail, d'OpenTopoMap et d'OpenStreetMap, donc une connexion est nécessaire.

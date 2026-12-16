# Sansfond

Enlève le fond des photos et des vidéos, avec ou sans fond vert, et exporte en transparence.
Tout se passe dans le navigateur : aucun fichier n'est envoyé sur un serveur.

## Fonctions

- **Fond vert ou bleu** : couleur reconnue automatiquement, pipette, tolérance, retrait des reflets. Aperçu en temps réel.
- **Fond vert qui ne remplit pas l'image** : mode combiné, choisi automatiquement. Dans l'écran vert, la couleur décide (vert sous un bras, manche de guitare) ; autour, l'IA enlève la pièce.
- **Contours fins** : la part exacte du sujet et du fond est retrouvée dans chaque pixel du bord, pour les mèches de cheveux et le flou de mouvement. Un fond vert mal éclairé est mesuré zone par zone.
- **Choisir au clic** : un clic sur un objet (guitare, chaise) l'enlève ou le garde ; il est ensuite suivi dans la vidéo.
- **Retouches** : pinceau pour enlever ou garder une zone. En vidéo, la zone suit le mouvement, change de forme avec le trou et disparaît quand il se referme.
- **Lecture fluide** : à l'arrêt, le passage est détouré d'avance (trait vert au-dessus du clip) ; la lecture et l'export réutilisent ce calcul.
- **Sauvegarde automatique** : fichiers, réglages, coupes et retouches se retrouvent en rouvrant la page, sur le même navigateur. Chrome et Edge gardent un lien vers les originaux ; les autres navigateurs, une copie privée.
- **Hors ligne** : après une première visite, le site s'ouvre sans connexion et s'installe comme un logiciel (Chrome, Edge). Chaque modèle d'IA doit avoir servi une fois.
- **Annuler, rétablir** : réglages, coupes, recadrage et retouches, séparément pour chaque fichier.
- **Zoom** : molette sur l'image, et Ctrl + molette sur la timeline.
- **Sans fond vert** : détourage par IA, avec trois modèles, du plus rapide au plus précis.
- **Par distance** : garde tout le premier plan, décor compris, et enlève ce qui est plus loin. La limite est proposée automatiquement, se vise d'un clic dans l'image ou se règle au curseur. En vidéo, chaque image est recalée sur la précédente pour que la limite ne bouge pas.
- **Plusieurs fichiers à la fois** : photos et vidéos mélangées, réglages propres à chacune ou copiés sur toutes, export de tout le lot dans un dossier (Chrome, Edge) ou en téléchargements successifs. Un fichier en échec est retenté une fois, n'arrête pas les autres, et sa cause s'affiche.
- **Passage à garder** : timeline avec vignettes, son et timecode ; seul le passage choisi est calculé et exporté. Le clip peut être coupé en plusieurs bouts, et les bouts inutiles retirés.
- **Recadrage** : cadre libre ou 16:9, 9:16, 1:1, 4:5, pour les photos et les vidéos.
- **Export photo** : PNG ou WebP transparent.
- **Export vidéo** : WebM VP9 transparent (web, OBS), MOV ProRes 4444 avec alpha 16 bits (montage), les deux avec le son, ou séquence PNG dans un ZIP. Définition réductible en 1080p, 720p ou 480p.
- **Temps et poids annoncés** : mesurés sur un essai de quelques images avant chaque export.

## Raccourcis clavier

| Touche | Action |
|---|---|
| Espace | Lire ou mettre en pause |
| ← → | Image précédente, suivante |
| I, O | Commencer, finir le passage ici |
| S | Couper à la tête de lecture |
| Suppr | Retirer ou remettre le bout sous la tête de lecture |
| Origine, Fin | Aller au début, à la fin du passage |
| Entrée, Échap | Appliquer, annuler le recadrage |
| Ctrl+Z, Ctrl+Maj+Z | Annuler, rétablir |
| Molette, + − | Zoomer |
| 0, 1 | Ajuster à la fenêtre, 100 % |
| X, V | Enlever, garder un objet au clic |
| E, G | Pinceau enlever, garder |
| Maj + molette | Taille du pinceau |
| C | Recadrer, puis appliquer |
| A | Original ou résultat |
| M | Son |
| ? | Liste des raccourcis |

## Mettre en ligne

Le site est statique, sans compilation. Sur GitHub : **Settings → Pages → Deploy from a branch → `main` / `(root)`**.

## Lancer en local

```sh
python -m http.server 8000
```

Puis ouvrir http://localhost:8000 (ouvrir `index.html` directement ne suffit pas : les modules JavaScript exigent un serveur).

## Navigateurs

| | Photos | Export vidéo |
|---|---|---|
| Chrome, Edge (ordinateur) | oui | oui |
| Firefox, Safari | oui, IA plus lente sans WebGPU | selon la version ; la séquence PNG est la plus sûre |

Testé en conditions réelles sur Chromium uniquement. Safari ne sait pas afficher la transparence d'un WebM.

L'encodeur ProRes est écrit en JavaScript pour ce site, d'après la description publique du format (SMPTE RDD 36), et vérifié avec ffmpeg. Ce n'est pas un encodeur certifié par Apple.

## Vitesse

Mesures sur une puce Intel UHD (i7-11800H), export 1080p avec l'encodage :

| Méthode | Temps par image |
|---|---|
| Fond vert | 0,05 s |
| IA « Personne, très rapide » | 0,1 s |
| IA « Personnes, plus fin » | 0,4 s |
| Par distance (720p) | 0,35 s |

Sur un PC portable à deux cartes graphiques, Chrome utilise souvent la moins puissante. Pour les deux modèles les plus lourds :
**Paramètres Windows → Système → Écran → Graphiques → Chrome → Options → Hautes performances**, puis relancer Chrome.

## Organisation

| Fichier | Rôle |
|---|---|
| `js/app.js` | Interface et état |
| `js/pool.js` | Liste des fichiers ouverts |
| `js/timeline.js` | Règle, vignettes, forme d'onde, coupes |
| `js/crop.js` | Cadre de recadrage |
| `js/compositor.js` | Incrustation, contours et couleurs (WebGL 2) |
| `js/screen.js` | Détection du fond vert et de sa place dans l'image |
| `js/segment.worker.js` | Modèles IA, dans un worker |
| `js/segmenter.js` | Dialogue avec le worker, stabilisation entre images |
| `js/depth.js` | Détourage par distance : limite proposée ou visée, échelle commune aux images d'une vidéo |
| `js/video.js` | Décodage et export vidéo (WebCodecs) |
| `js/cache.js` | Masques calculés d'avance |
| `js/touch.js`, `js/track.js` | Retouches au pinceau et suivi du mouvement |
| `js/select.js`, `js/select.worker.js` | Choix d'un objet au clic et suivi |
| `js/cut.js` | Coupes d'un clip |
| `js/store.js` | Sauvegarde automatique |
| `js/estimate.js` | Temps et poids d'un export |
| `sw.js`, `manifest.webmanifest` | Fonctionnement hors ligne et installation |
| `js/zoom.js` | Zoom et déplacement dans l'image |
| `js/prores.js`, `js/prores.worker.js` | Encodeur ProRes 4444, sur plusieurs cœurs |
| `js/zip.js` | Archive ZIP |

## Modifier le site

Un nouveau fichier JavaScript s'ajoute à la liste `FILES` de `sw.js`. Si une bibliothèque change de version, mettre aussi à jour `NEEDED` et le numéro de `LIBS`.

## Composants tiers

Chargés à l'usage depuis jsDelivr et Hugging Face, versions figées. Tous sont gratuits et libres, usage commercial compris. Les modèles tournent sur l'appareil du visiteur : ni serveur, ni clé, ni coût à l'utilisation.

| Composant | Licence |
|---|---|
| [Transformers.js](https://github.com/huggingface/transformers.js) | Apache 2.0 |
| [Lucide](https://lucide.dev) (icônes, incluses dans la page) | ISC |
| [Mediabunny](https://github.com/Vanilagy/mediabunny) | MPL 2.0 |
| [MediaPipe Selfie Segmentation](https://huggingface.co/onnx-community/mediapipe_selfie_segmentation) (personne, très rapide) | Apache 2.0 |
| [MODNet](https://huggingface.co/Xenova/modnet) (personnes) | Apache 2.0 |
| [EdgeTAM](https://huggingface.co/onnx-community/EdgeTAM-ONNX) (choix au clic) | Apache 2.0 |
| [Depth Anything V2 Small](https://huggingface.co/onnx-community/depth-anything-v2-small) (distance) ; les versions plus grandes de ce modèle interdisent l'usage commercial | Apache 2.0 |
| [BiRefNet lite](https://huggingface.co/wonfy/BiRefNet_lite-ONNX-webgpu) (tout sujet) | MIT |
| [BiRefNet lite 512](https://huggingface.co/studioludens/birefnet-lite-512) (sans WebGPU complet) | MIT |

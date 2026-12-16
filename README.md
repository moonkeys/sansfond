# Sansfond

Enlève le fond des photos et des vidéos, avec ou sans fond vert, et exporte en transparence.
Tout se passe dans le navigateur : aucun fichier n'est envoyé sur un serveur.

## Fonctions

- **Fond vert ou bleu** : couleur reconnue automatiquement, pipette, tolérance, retrait des reflets. Aperçu en temps réel.
- **Sans fond vert** : détourage par IA, pour tout type de sujet ou spécialisé pour les personnes.
- **Export photo** : PNG ou WebP transparent.
- **Export vidéo** : WebM VP9 transparent avec le son, ou séquence PNG dans un ZIP pour le montage.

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

Pour obtenir un MOV ProRes 4444 avec alpha à partir du WebM :

```sh
ffmpeg -c:v libvpx-vp9 -i clip-sans-fond.webm -c:v prores_ks -profile:v 4444 -pix_fmt yuva444p10le -c:a pcm_s16le clip.mov
```

## Organisation

| Fichier | Rôle |
|---|---|
| `js/app.js` | Interface et état |
| `js/compositor.js` | Incrustation, contours et couleurs (WebGL 2), détection du fond vert |
| `js/segment.worker.js` | Modèles IA, dans un worker |
| `js/segmenter.js` | Dialogue avec le worker, stabilisation entre images |
| `js/video.js` | Décodage et export vidéo (WebCodecs) |
| `js/zip.js` | Archive ZIP |

## Composants tiers

Chargés à l'usage depuis jsDelivr et Hugging Face, versions figées.

| Composant | Licence |
|---|---|
| [Transformers.js](https://github.com/huggingface/transformers.js) | Apache 2.0 |
| [Mediabunny](https://github.com/Vanilagy/mediabunny) | MPL 2.0 |
| [MODNet](https://huggingface.co/Xenova/modnet) (personnes) | Apache 2.0 |
| [BiRefNet lite](https://huggingface.co/wonfy/BiRefNet_lite-ONNX-webgpu) (tout sujet) | MIT |
| [BiRefNet lite 512](https://huggingface.co/studioludens/birefnet-lite-512) (sans WebGPU complet) | MIT |

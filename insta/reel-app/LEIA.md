# Reel "tela do app + trend" (formato aprovado em 12/12/2026)

1. Servidor local na raiz do repositório: `python3 -m http.server 8765`
2. `python3 captura.py` grava as telas da demonstração em `cap/`
3. Copie `BricolageGrotesque-Bold.ttf` e `icon-192.png` para esta pasta
4. `python3 edita.py` gera `v.mp4` (1080x1920, 30 fps, cortes de no máximo 2s)
5. Trilha do Pixabay Music (uso livre) + efeitos (pop, whoosh, ding, tecla) misturados com ffmpeg, depois `-c:v copy`
6. Antes de enviar: assistir inteiro na velocidade real

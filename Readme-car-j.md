Como atualizar no futuro sem perder nada

1. Atualizar a main local e do seu fork com o projeto principal:

```bash
git checkout main
git pull upstream main
git push origin main
```

2. Trazer as atualizações para a sua branch e atualizar o container:

```bash
git checkout minhas-alteracoes
git merge main
git push origin minhas-alteracoes
docker compose pull
docker compose up -d
```
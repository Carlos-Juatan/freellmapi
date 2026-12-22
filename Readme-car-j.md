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


## Adicionar o Mapa (Codegraph)

Para instalar o [`@colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph) e configurar no projeto, você tem estas opções:

1. **Instalar globalmente via npm (recomendado para usar `codegraph` depois)** e rodar o comando no projeto:
   ```bash
   npm i -g @colbymchenry/codegraph
   codegraph install --target=antigravity --location=local --yes
   ```
2. **Instalar via script standalone (sem precisar do npm global)**:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/colbymchenry/codegraph/main/install.sh | sh
   codegraph install --target=antigravity --location=local --yes
   ```
3. **Executar via `npx` sem instalar globalmente**:
   ```bash
   npx @colbymchenry/codegraph install --target=antigravity --location=local --yes
   ```

> **Observação:** após o `install`, normalmente é necessário rodar `codegraph init` na raiz do projeto (para gerar o índice `.codegraph/`) e reiniciar o Antigravity para carregar a configuração MCP.




## Caso dê erro de falha na conexão MCP com o Antigravity

Pode dar o aviso na saída — a **integração MCP com o Antigravity foi pulada**:

```
▲  Antigravity IDE: skipped — does not support --location=local.
```

O Antigravity não suporta instalação com `--location=local`, apenas global. Para concluir a integração:

1. **Rode o `install` sem `--location=local`:**
   ```bash
   codegraph install --target=antigravity --yes
   ```
2. **Reinicie o Antigravity** para ele carregar o servidor MCP do CodeGraph.

### Dois extras que valem a pena observar
- **`.codegraph/` no Git:** o `git status` mostra `?? .codegraph/` (apesar de `*.db` já estar no [.gitignore](file:///home/carj-home/Documentos/_Dev_Ops_/FREE_LLMs_Tokens/freellmapi/.gitignore), a pasta ainda aparece como não rastreada). Se quiser, posso adicionar `.codegraph/` ao [.gitignore](file:///home/carj-home/Documentos/_Dev_Ops_/FREE_LLMs_Tokens/freellmapi/.gitignore).
- **Anotação no README:** o comando em [Readme-car-j.md](file:///home/carj-home/Documentos/_Dev_Ops_/FREE_LLMs_Tokens/freellmapi/Readme-car-j.md#L22-L26) ainda está com `--location=local`.

## Visualizar o mapa

O CodeGraph é focado principalmente em servir o grafo de código (`.codegraph/codegraph.db`) para agentes de IA via MCP, mas você pode visualizar e consultar o índice destas formas:

### 1. Pelo navegador (interface web local)
Se a sua versão tiver o visualizador web habilitado, rode na raiz do projeto:
```bash
CODEGRAPH_UI=1 codegraph ui
```
Ele abre um visualizador local somente leitura (com busca de símbolos, callers/callees, hierarquia de tipos e mapa de módulos). Você também pode passar `--port <número>` ou `--no-open`.

### 2. Pelo próprio terminal
Para conferir todos os comandos disponíveis na versão `v1.6.7` (como consultas, status e estatísticas):
```bash
codegraph --help
```

### 3. Pelo Antigravity (via MCP)
Como a configuração `~/.gemini/config/mcp_config.json` acabou de ser atualizada, **reinicie o Antigravity** para carregar o servidor MCP. Depois disso, você pode pedir diretamente no chat coisas como "mostre quem chama a função X" ou "qual o impacto de alterar o arquivo Y", e o agente consultará o grafo automaticamente.

### 4. No editor (extensão)
Se quiser uma visualização integrada na barra lateral do VS Code / editor compatível, existe a extensão **Codegraph Explorer** no marketplace.
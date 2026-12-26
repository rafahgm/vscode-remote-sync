# SFTP File Sync

Extensão do VS Code que recria o recurso Deployment das IDEs JetBrains: transferir arquivos entre o projeto local e servidores remotos via SFTP.

## Linguagem

### Servidores

**Servidor**:
Um destino remoto configurado no projeto, com nome, dados de conexão SFTP e uma lista de Mapeamentos.
_Evitar_: Host, remoto, deployment, conexão

**Servidor padrão**:
O Servidor usado pelas ações quando nenhum outro é escolhido explicitamente. O projeto pode marcar um, e cada pessoa pode escolher outro para si.
_Evitar_: Servidor default, servidor ativo

**Raiz do servidor**:
O diretório do Servidor a partir do qual os Caminhos remotos são expressos e o Navegador remoto começa.
_Evitar_: Root path, diretório base, home

**Mapeamento**:
Uma associação entre uma pasta local do projeto e um Caminho remoto de um Servidor.
_Evitar_: Mapping, path mapping, vínculo

**Caminho remoto**:
O local de um arquivo ou pasta no Servidor, relativo à Raiz do servidor, que corresponde a um caminho local por meio de um Mapeamento.
_Evitar_: Deployment path, caminho de deploy

### Transferência

**Upload**:
Enviar arquivos locais para os Caminhos remotos correspondentes em um Servidor.
_Evitar_: Deploy, publicar, push

**Download**:
Trazer arquivos de um Servidor para os caminhos locais correspondentes.
_Evitar_: Pull, baixar do deploy

**Conflito**:
Situação em que o arquivo de destino de uma transferência foi alterado desde a última transferência registrada daquele arquivo. Na primeira transferência, quando ainda não há Registro, é o caso em que o destino difere da origem e é mais novo que ela.
_Evitar_: Arquivo mais novo, divergência

**Registro de transferência**:
O que a extensão lembra, por arquivo e por Servidor, do estado dos dois lados na última transferência bem-sucedida, ou na última vez em que foram encontrados iguais. É a referência para detectar Conflitos e pertence à máquina de cada pessoa, não ao projeto.
_Evitar_: Cache, histórico de sync, estado de deploy

**Exclusão**:
Um padrão de caminho que deixa arquivos fora de qualquer transferência. Pode valer para o projeto inteiro ou para um só Servidor.
_Evitar_: Ignore, excluded path, filtro

### Navegação

**Navegador remoto**:
A visão em árvore dos arquivos de um Servidor, por onde é possível abri-los e editá-los diretamente no Servidor.
_Evitar_: Remote browser, explorador remoto, Browse Remote Host

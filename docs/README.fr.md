# Super Codex

Super Codex est un agent de programmation multi-modèles avec la même interface sur ordinateur et sur téléphone. Son moteur intégré accède à GPT, Claude, Gemini, Grok, Kimi, DeepSeek, GLM et à d’autres modèles via une autorisation officielle, une clé API ou un serveur compatible.

[简体中文](../README.md) · [English](README.en.md)

## Ce qu’il fait

- **Un espace de travail familier** : espaces de travail → sessions → onglets ; le fil affiche en direct les étapes `Shell`, `Édition`, `Réflexion`…, dépliables pour voir la sortie des commandes et les diffs ; panneau « Fichiers / Modifications », bouton `Commit`, historique, recherche, planifications.
- **Son propre moteur — par défaut, rien d’autre ne tourne**
  - **Moteur intégré** : il parle directement quatre protocoles natifs — OpenAI Responses, OpenAI Chat Completions (avec les paramètres de réflexion propres à DeepSeek, Kimi, GLM, Qwen), Anthropic Messages, Gemini (generateContent, Interactions en option). Chaque famille de modèles reçoit le jeu d’outils auquel elle est habituée (`apply_patch` + `shell_command` pour GPT, `Bash/Read/Edit/Write…` pour Claude, de même pour Gemini, Kimi et DeepSeek), et le raisonnement est renvoyé selon les règles de chaque fournisseur. La boucle d’agent, les outils, les validations, le compactage du contexte et les sous-agents sont ceux de Super Codex.
  - **Clients externes facultatifs, désactivés par défaut**. Activez Codex (`codex app-server`), Claude Code (Agent SDK) ou les clients ACP de votre choix pour utiliser leur connexion et leur moteur.
- **Gestion des fournisseurs** : API des éditeurs et relais tiers côte à côte, choisis session par session, sans toucher à aucune configuration globale ; un catalogue de fournisseurs repris de CC Switch (plusieurs centaines de modèles prédéfinis, plus d’une centaine de fournisseurs) avec test de vitesse des points d’accès, test de connexion et import par lien, ainsi que l’import en un clic des profils CC Switch existants.
- **Conversations d’autres agents** : les sessions locales de Codex, Claude Code, Kimi Code, opencode, DeepSeek Harness, Gemini CLI, Qwen Code, etc. s’importent avec leurs appels d’outils, leurs diffs et leur raisonnement, puis se poursuivent normalement.
- **Changer de modèle sans perdre le fil** : une conversation passe de GPT à Claude, Gemini, Kimi, DeepSeek… ou du moteur intégré à un client externe activé ; les tours précédents sont transmis au nouveau modèle.
- **Serveurs MCP** : le moteur intégré se connecte aux serveurs MCP (stdio / HTTP / SSE) et peut récupérer ceux déjà configurés dans Claude Code, Codex, opencode, Gemini CLI et d’autres outils.
- **Sous-agents** : le modèle peut confier une tâche autonome à un sous-agent au contexte vierge (plusieurs en parallèle) et n’en récupérer que le compte rendu.
- **Points de restauration** : l’espace de travail est photographié autour de chaque tour ; revenir à un message antérieur peut aussi restaurer les fichiers modifiés depuis.
- **Worktrees** : comme dans Codex, une conversation travaille dans la copie locale ou dans un worktree Git à elle, passe de l’un à l’autre (la conversation et son code ensemble) et peut nommer la branche de son worktree ; les worktrees sont sauvegardés par instantané avant d’être nettoyés à l’archivage ou au-delà du nombre conservé, et peuvent être restaurés.
- **Objectifs permanents (`/goal`)** : comme dans Codex, l’agent avance tour après tour et ne déclare l’objectif atteint qu’après en avoir vérifié les preuves ; le temps et les jetons sont comptés, et un budget de jetons peut être fixé.
- **Les commandes en arrière-plan se signalent** : quand une commande lancée en arrière-plan (compilation, tests, serveur) se termine, le modèle en est informé, et une conversation au repos réveille l’agent pour traiter le résultat.
- **Contrôle depuis le téléphone sur le réseau local** : ouvrez l’adresse locale de l’ordinateur dans le navigateur du téléphone, scannez le QR code ou saisissez le code d’appairage, puis suivez l’avancement, envoyez des messages, arrêtez une tâche, approuvez des commandes.
- **Langues de l’interface** : 简体中文, Français, English, réglables par appareil.

## Démarrage rapide

Node.js 22.18 ou plus récent est requis (24 recommandé).

```bash
npm install
```

```bash
npm run build
```

`npm run build` construit l’interface (`web/dist`) et le serveur (`server-dist`). Le serveur fonctionne aussi sans construction (Node exécute directement les sources TypeScript), mais construit il démarre plus vite et prend moins de mémoire ; les lanceurs le reconstruisent d’eux-mêmes quand les sources ont changé, et reviennent aux sources quand la construction est impossible.

```bash
npm start
```

Ouvrez ensuite <http://localhost:4680>. Sous Windows, vous pouvez aussi double-cliquer sur `start.cmd` ou utiliser le raccourci **Super Codex** du Bureau (créé par `npm run shortcut` ; il lance la fenêtre de bureau).

L’application de bureau repose sur Electron ; si aucun exécutable n’est présent dans `node_modules/electron/dist`, lancez une fois `npm run desktop:install`, puis `npm run desktop` ou le raccourci.

Options utiles : `--port 4700`, `--no-lan` (écoute locale uniquement), `--require-auth` (appairage exigé même en local), `--cert x.pem --key y.pem` (HTTPS), `--data-dir <dossier>`.

## Configurer les modèles

Ouvrez **Réglages → Fournisseurs** pour accéder aux services officiels, configurer une clé API ou importer depuis CC Switch.

### Accès officiel

Ouvrez **Réglages → Fournisseurs → Accès officiel** sur l’ordinateur qui héberge Super Codex. Après autorisation dans le navigateur, les modèles du compte apparaissent dans le sélecteur. Le même écran permet d’actualiser les modèles ou de déconnecter le compte.

| Canal | Autorisation et facturation |
|---|---|
| ChatGPT | Sélectionnez **Continuer avec ChatGPT** et autorisez l’utilisation du forfait. Les modèles disponibles dépendent du compte et de l’espace de travail. [Documentation OpenAI](https://developers.openai.com/siwc/token-sharing-open-source) |
| Kimi Code | Créez une clé Kimi Code pour un usage interactif personnel et sélectionnez sa région. Les appels utilisent le quota Code disponible. [Documentation Kimi Code](https://www.kimi.com/code/docs/) |
| Gemini Google Cloud | Activez l’API Gemini dans votre projet. Créez un client OAuth Google de type **Application de bureau**, puis saisissez son identifiant, son secret et l’identifiant ou le numéro du projet. Autorisez un compte Google habilité à utiliser ce projet. [Documentation OAuth Gemini](https://aistudio.google.com/docs/oauth) |
| Claude Console | Configurez une application OAuth Claude, un profil utilisateur et une identité de charge de travail. Un administrateur ou un membre chargé de la facturation peut associer son organisation à la facturation API. [Documentation Claude Linked billing](https://platform.claude.com/docs/en/manage-claude/oauth-apps/organization-billing-connections) |
| Clés API officielles | OpenAI, Claude, Gemini, Grok, Kimi, DeepSeek, GLM, Qwen, MiniMax, Doubao et Mistral utilisent la facturation de leur plateforme de développement. |

Pour Claude Console, enregistrez `http://127.0.0.1:*/auth/callback` comme adresse de retour de développement local. Définissez `SUPER_CODEX_CLAUDE_OAUTH_CLIENT_ID`, `SUPER_CODEX_CLAUDE_OAUTH_USER_PROFILE_ID` et `ANTHROPIC_IDENTITY_TOKEN_FILE` avant de lancer Super Codex. La dernière variable désigne le fichier JWT renouvelé par le fournisseur d’identité. [Référence OAuth Claude](https://platform.claude.com/docs/en/manage-claude/oauth-apps/oauth-reference)

### Clés API et relais tiers

Dans « Fournisseurs », cliquez sur **Ajouter un fournisseur** et choisissez d’abord un fournisseur (recherche possible, y compris par nom chinois ou alias) ; les éditions d’un même fournisseur (protocole / formule / site chinois ou international) se changent en haut du formulaire. « Configuration personnalisée » part d’un formulaire vide. Ce parcours et le catalogue sont repris de [CC Switch](https://github.com/farion1231/cc-switch) (licence MIT, voir [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)).

- **Clé API** : un lien « Obtenir une clé API » mène directement à la page des clés du fournisseur.
- **Adresse** : « Gérer et tester la vitesse » chronomètre les adresses prédéfinies et celles que vous ajoutez, puis sélectionne la plus rapide.
- **Récupérer les modèles** : fonctionne avant l’enregistrement ; saisissez l’adresse et la clé, récupérez, cochez les modèles à utiliser.
- **Tester** : envoie une vraie requête très courte et indique si elle aboutit, la durée totale et le délai avant le premier jeton.
- **Importer depuis un lien** : collez un lien `ccswitch://v1/import?...`, vérifiez l’aperçu, importez.
- Valeurs de gabarit (un identifiant de compte Cloudflare, par exemple), en-têtes personnalisés, User-Agent personnalisé, mode « URL complète » et vue JSON se trouvent dans le formulaire.

- Quatre protocoles au choix : **OpenAI Responses** (relais de type Codex), **OpenAI Chat Completions**, **Anthropic Messages** (relais de type Claude Code), **Gemini**.
- L’URL de base peut se terminer ou non par `/v1`.
- La liste des modèles peut être récupérée auprès du fournisseur ou saisie à la main ; chaque modèle a ses propres niveaux d’effort de raisonnement (par exemple `low, medium, high, xhigh, max, ultra`), sa fenêtre de contexte, etc.
- Si un point d’accès refuse un paramètre qu’il ne connaît pas, celui-ci est retiré et la requête relancée ; le réglage est mémorisé pour la durée de l’exécution.
- **Exécution** : les fournisseurs de type Responses ou Anthropic sont servis par le moteur intégré par défaut. Ils peuvent être confiés à Codex ou à Claude Code (comme le ferait CC Switch, mais pour la session en cours seulement) — ce qui demande que ce client externe soit activé ; l’enregistrement l’active pour vous. Tant que le client est désactivé, le fournisseur continue de passer par le moteur intégré.

### Importer depuis CC Switch

« Fournisseurs → Importer depuis CC Switch » lit les profils de `~/.cc-switch` (applications Claude, Codex, Kimi, DeepSeek Harness, opencode…) ainsi que les variables d’environnement usuelles ; cochez ceux à importer. Les clés ne sont lues que par le serveur local et ne sont jamais envoyées au navigateur.

Les entrées importées gardent leur nom et les modèles indiqués dans leur profil, et passent toutes par le moteur intégré ; pour en avoir d’autres, ouvrez le fournisseur et choisissez « Récupérer les modèles ». Un même relais porte souvent le même nom dans plusieurs applications de CC Switch (un profil pour Responses, un autre pour Chat Completions, par exemple) : chacun devient une entrée distincte, et le sélecteur de modèles comme les listes déroulantes ajoutent le protocole et l’hôte aux entrées de même nom (et, s’ils sont identiques eux aussi, l’outil d’où vient l’entrée), pour les distinguer.

L’import reprend ce que dit le profil CC Switch : le protocole réellement parlé par le point d’accès (un profil Codex dont CC Switch traduit les requêtes vers Chat Completions ou Anthropic est importé avec ce protocole), la taille de contexte et le niveau de raisonnement réglés pour le modèle (1M, `ultra`…), le nom donné à un modèle. Tant qu’aucun modèle n’a été choisi ici, les nouvelles conversations démarrent avec le profil en cours d’utilisation dans CC Switch. Si un profil est modifié plus tard dans CC Switch, la fenêtre d’import signale l’entrée « Diffère de CC Switch » ; cochez-la pour l’aligner (les conversations restent liées au même fournisseur). Les fournisseurs ajoutés à la main ne sont jamais modifiés par un import.

### Clients externes facultatifs

Dans Réglages → Clients externes, chaque client dispose d’un interrupteur **désactivé par défaut**. Le client correspondant permet de reprendre ses sessions existantes.

- **Désactivé** : le code qui le pilote n’est pas chargé, l’ordinateur n’est pas fouillé, aucun processus n’est lancé ; les entrées de la liste des modèles qui en dépendent portent la mention « Client désactivé » et n’apparaissent pas dans le sélecteur.
- **Activé** : Super Codex vérifie s’il est installé et connecté (le client n’est lancé une fois pour cela que lorsque vous basculez l’interrupteur ou cliquez sur Actualiser) ; une fois connecté, ses modèles apparaissent dans le sélecteur.
- **Arrêté quand il ne sert pas** : un client ne tourne que pendant qu’une conversation l’utilise. Un processus qu’aucune conversation n’utilise s’arrête vite (Codex après une minute environ, les clients ACP après 45 secondes environ) ; celui qui porte des conversations mais reste inactif 10 minutes s’arrête aussi, et le message suivant le relance et rouvre la session. Un client incapable de rouvrir une session est conservé jusqu’à la fin de la conversation.
- **Désactiver un client en cours d’utilisation** : la conversation n’est pas perdue. Le message suivant est pris en charge par le moteur intégré (avec le compte rendu de la conversation), et le fil indique que le modèle a changé.

| Client | Remarques |
|---|---|
| Codex | Connexion avec le compte ChatGPT (navigateur ou code d’appareil — ce dernier fonctionne aussi depuis le téléphone) ; affiche les quotas sur 5 heures et sur la semaine, d’où provient le `% sem.` de la barre latérale |
| Claude Code | Utilise la session propre à Claude Code |
| Kimi Code CLI | Piloté via ACP, connecté avec votre compte Kimi (`npm i -g @moonshot-ai/kimi-code` ; il partage la connexion de l’application de bureau Kimi Code) |
| opencode | Piloté via ACP, avec la connexion et les modèles configurés dans opencode ; le CLI fourni avec l’application de bureau OpenCode est utilisé s’il est présent |
| Gemini CLI | Piloté via ACP ; **Se connecter** lance la connexion Google de Gemini CLI lui-même (le navigateur s’ouvre). Il peut aussi fonctionner avec une clé d’API saisie dans le fournisseur (ajoutez un point d’accès pour passer par une passerelle compatible Gemini) |
| Qwen Code | Piloté via ACP ; les versions actuelles de Qwen Code ne se connectent qu’avec une clé d’API : saisissez dans le fournisseur la clé, un point d’accès compatible OpenAI et le modèle par défaut |
| Agents personnalisés (ACP) | Programmes compatibles ACP que vous avez ajoutés vous-même dans Fournisseurs ; l’entrée n’apparaît que s’il en existe, et un seul interrupteur les couvre tous |

Pour un client absent, la commande d’installation est indiquée une fois l’interrupteur basculé. Codex et le Claude Agent SDK sont installés comme dépendances optionnelles par `npm install`.

Les clients décrivent leurs appels d’outils de façons différentes ; Super Codex les présente de la même manière : une ligne Shell montre la commande elle-même, une ligne de fichier le nom du fichier avec `+ajouts −retraits`, et quand un client ne fournit pas de diff (le `write` d’opencode), il est calculé. La demande d’autorisation de Kimi montre déjà ce qui va être écrit.

### Prise en charge native par fournisseur

Le moteur intégré ne traite pas tous les modèles comme « compatibles OpenAI ». Il emploie les paramètres documentés par chaque fournisseur : activation et profondeur de la réflexion, règles de renvoi du raisonnement, particularités des appels d’outils, champs de cache et d’utilisation, recherche web intégrée. Sont couverts GPT, Claude, Gemini, Grok, Kimi, GLM, MiMo, DeepSeek, MiniMax, Hunyuan (HY), Qwen, Doubao, entre autres ; les modèles sans règle particulière fonctionnent de façon générique, et un paramètre refusé par un point d’accès est retiré avant de relancer la requête.

Chaque famille de modèles reçoit aussi les noms d’outils et les arguments de l’agent de son propre fournisseur, car c’est sur eux que les modèles ont été entraînés et réglés :

| Modèles | Vocabulaire d’outils repris de |
|---|---|
| GPT | Codex (`shell_command`, `apply_patch`, `update_plan`…) |
| Claude, Doubao | Claude Code (`Bash`, `Read`, `Edit`, `Write`, `TodoWrite`…) |
| Gemini | Gemini CLI (`run_shell_command`, `replace`, `write_todos`…) |
| Kimi | Kimi Code 2.x |
| DeepSeek | DeepSeek Harness (dsh) |
| GLM | ZCode |
| Grok | Grok Build |
| MiMo | MiMo Code |
| MiniMax | MiniMax Code |
| Hunyuan | CodeBuddy |
| Qwen | Qwen Code |

Ce qui a été vérifié auprès de services réels :

| Modèles | Comment |
|---|---|
| GPT, Claude, DeepSeek, Kimi | Texte et appels d’outils sur de vrais points d’accès (protocoles Responses, Chat Completions et Anthropic) |
| GLM, MiniMax, MiMo, Hunyuan, Qwen | Texte et appels d’outils sur les vrais modèles (via l’interface compatible OpenAI d’un relais agrégateur) |
| Gemini, Grok | Requêtes : forme validée par les API en ligne des fournisseurs (`check-live-schema`, voir Développement ; sans compte). Réponses : rejouées à partir d’**enregistrements des API des éditeurs** — ceux que conserve Gemini CLI de Google (texte, réflexion, appels d’outils signés, appels parallèles, réponses vides, appel malformé, décompte) et les captures de flux Gemini 3 et Grok de l’AI SDK (voir `tests/fixtures/recorded`) ; des sessions enregistrées entières sont déroulées avec exécution réelle des outils. Pas encore fait : une génération en direct avec une clé Gemini ou Grok à vous — aucun des 20 points d’accès de cette machine ne sert ces modèles |

Rejouer ces réponses réelles a révélé trois défauts, corrigés : un appel d’outil de Gemini 3 dont les arguments arrivent par morceaux était découpé en plusieurs appels incomplets ; Grok compte les jetons de réflexion à part dans Chat Completions (et les facture en sortie), si bien que l’utilisation et le coût étaient sous-estimés ; la recherche web propre à xAI s’affichait « web search » au lieu de sa requête. Deux situations suivent désormais les règles de Gemini CLI lui-même : une erreur de quota est distinguée entre limite par minute (attendre le délai indiqué par le service) et limite quotidienne (le dire tout de suite au lieu d’attendre pour rien) ; une réponse vide ou réduite à de la réflexion est redemandée avec une note d’explication, jusqu’à trois fois pour Gemini (une fois pour les autres modèles).

À l’ajout d’un fournisseur, l’édition sélectionnée par défaut parmi celles d’un même fournisseur est le protocole qui convient le mieux à ses propres points d’accès pour un agent (Responses pour xAI et Volcengine Ark, Anthropic pour MiniMax, Chat Completions pour GLM, MiMo, Hunyuan, Qwen et DeepSeek).

## Importer les conversations d’autres agents

« Historique → Importer des conversations » (ou le menu à côté du titre « Espaces de travail » de la barre latérale) liste les sessions des autres agents présents sur cet ordinateur :

| Source | Emplacement |
|---|---|
| Codex | `~/.codex/sessions` (y compris les journaux compressés en zstd et les sessions archivées) |
| Claude Code | `~/.claude/projects` |
| Kimi Code | `~/.kimi-code` |
| opencode | `~/.local/share/opencode/opencode.db` |
| DeepSeek Harness | `~/.dsh` |
| Gemini CLI, Qwen Code, Copilot CLI, Pi, Grok Build | leurs propres dossiers de données |

- Recherche, filtre par dossier de projet et aperçu avant l’import ; par défaut, chaque conversation rejoint l’espace de travail de son dossier d’origine.
- Un fichier isolé peut aussi être déposé : un fichier de session Codex ou Claude Code, ou un export de données ChatGPT / Claude.ai (`conversations.json`).
- **Poursuivre** : une conversation importée de Codex et poursuivie avec le CLI officiel Codex dérive de la session d’origine ; Codex conserve tout son contexte natif et l’original reste intact. Il en va de même pour Claude Code (dans le dossier d’origine). Avec tout autre modèle, les tours précédents sont transmis comme contexte.
- Tout est analysé sur cet ordinateur ; rien n’est envoyé ailleurs et les données des autres agents ne sont jamais modifiées.

## Objectifs permanents et commandes en arrière-plan

Saisissez `/goal faire passer tous les tests` pour fixer un objectif permanent ; cela fonctionne comme dans Codex. Tant que l’objectif est en cours, l’agent y est renvoyé après chaque tour, au lieu qu’on lui demande sans cesse s’il a fini. Il ne le déclare atteint qu’une fois que les preuves actuelles (fichiers, sorties de commandes, résultats de tests) établissent chaque exigence, et bloqué seulement quand le même obstacle revient trois tours de suite. La pastille au-dessus de la zone de saisie indique l’état, le temps et les jetons ; elle affiche l’objectif complet et permet de le mettre en pause, de le reprendre, de le modifier ou de l’effacer (ou saisissez `/goal pause`, `/goal resume`, `/goal edit`, `/goal clear`). Fixer un nouvel objectif alors qu’un autre n’est pas terminé demande d’abord confirmation. `/goal --budget 500k …` donne un budget de jetons à l’objectif : une fois épuisé, l’agent conclut et s’arrête. Arrêter l’agent vous-même, un tour en échec ou deux tours qui ne font rien mettent l’objectif en pause. Dans le moteur intégré, le modèle utilise les outils `get_goal`, `create_goal` et `update_goal` de Codex ; les clients externes l’indiquent par `GOAL COMPLETE` ou `GOAL BLOCKED` dans leur dernier message.

Le moteur intégré permet au modèle de lancer les commandes longues en arrière-plan. Quand l’une d’elles se termine, le modèle en est informé (code de sortie et dernières lignes) au lieu de devoir la surveiller ; si la conversation est au repos à ce moment-là, l’agent est réveillé pour traiter le résultat, et une note dans le fil signale que le tour a démarré de lui-même. Une commande arrêtée par l’agent ou par vous ne réveille rien.

Dans les longues conversations, dès qu’environ 60 % de la fenêtre de contexte est utilisée, les sorties volumineuses des appels d’outils anciens sont d’abord effacées (les appels et leurs premières lignes restent) ; le résumé de toute la conversation n’intervient que si cela ne suffit pas.

## Serveurs MCP

Dans « Réglages → Serveurs MCP », ajoutez une commande locale (stdio) ou une adresse distante (HTTP / SSE). Une fois connecté, les outils du serveur apparaissent dans toutes les conversations sous la forme `mcp__serveur__outil` ; chaque outil peut être désactivé.

- « Importer… » retrouve les serveurs MCP déjà configurés dans Claude Code, Claude Desktop, Codex, Gemini CLI, Qwen Code, opencode, Cursor, VS Code et CC Switch.
- Les clés présentes dans les variables d’environnement et les en-têtes restent sur cet ordinateur et ne sont plus affichées ; écrivez `${NOM}` pour lire une valeur dans l’environnement.
- Permissions : les outils qu’un serveur déclare en lecture seule s’exécutent directement ; les autres demandent confirmation la première fois, avec « autoriser pour cette session » et « toujours autoriser ».
- Les serveurs configurés ici sont aussi transmis à Claude Code et aux clients externes pilotés par ACP, lorsqu’ils sont activés.

## Worktrees (Local / Worktree)

Comme dans Codex, une conversation peut travailler dans un worktree Git de son projet : plusieurs agents modifient le même dépôt sans toucher aux fichiers des autres — ni aux vôtres.

- Nouvelles conversations : au-dessus de la zone de saisie de la page d’accueil, choisissez Local ou Worktree, et la branche de départ. Les worktrees sont créés dans `worktrees` du dossier de données (modifiable dans Réglages → Général), en HEAD détachée ; partir de la branche actuelle y copie les modifications locales non validées. Les fichiers ignorés ne sont pas copiés, sauf ceux listés dans `.worktreeinclude` à la racine du dépôt (motifs gitignore, `.env` par exemple).
- Le badge Local / Worktree à côté du titre de la conversation : transférer vers un worktree ou en local (la conversation et son code passent ensemble : vers le worktree, la copie locale en garde un `git stash` de secours ; en local, les modifications du worktree y sont appliquées, et en cas de conflit rien ne change d’aucun côté), créer une branche ici, ouvrir le dossier, supprimer le worktree.
- `/worktree` continue la conversation dans un nouveau worktree ; `/worktree <tâche>` en commence une nouvelle dans un worktree.
- À l’archivage de la conversation, ou au-delà du nombre de worktrees conservés (15 par défaut, hors épinglés et en cours), un instantané est gardé (`refs/super-codex/worktrees/…`) avant la suppression du dossier ; la conversation peut le restaurer en un clic. Supprimer une conversation supprime son worktree ; une branche créée là reste dans le dépôt.

## Revenir à un message et points de restauration

Chaque message envoyé possède un bouton « revenir » : un nouvel onglet s’ouvre avec la conversation telle qu’elle était avant ce message, et le message revient dans la zone de saisie pour être modifié puis renvoyé. Si des fichiers ont changé depuis, cochez « restaurer aussi les fichiers » pour les remettre dans leur état d’alors (les fichiers créés ensuite sont supprimés).

Les points de restauration sont conservés dans le dossier de données de Super Codex (un dépôt git fantôme par espace de travail) et ne touchent jamais au `.git` de votre projet ; ils couvrent tous les moteurs ainsi que les modifications faites par des commandes shell. Les très grands espaces de travail (une capture de plus d’une dizaine de secondes) les désactivent automatiquement. Ils se désactivent dans « Réglages → Général ».

## Contrôle depuis le téléphone

1. L’ordinateur et le téléphone doivent être sur le même réseau local.
2. Sur l’ordinateur, ouvrez **Réglages → Accès à distance** (l’icône de serveur en bas de la barre latérale) ; scannez le QR code avec le téléphone, ou ouvrez l’adresse affichée dans son navigateur et saisissez le code d’appairage à 6 chiffres.
3. Un appareil appairé le reste ; vous pouvez le révoquer sur la même page.

À savoir :

- À la première écoute sur le réseau, le pare-feu Windows peut demander d’autoriser Node.js : acceptez pour les « réseaux privés ».
- Sur le réseau local, le trafic est en HTTP non chiffré par défaut : à n’utiliser que sur un réseau de confiance ; pour chiffrer, démarrez avec `--cert/--key`. En HTTP simple, le navigateur ne donne pas accès au microphone : la dictée n’est pas disponible.
- Pour ne pas ouvrir l’accès au réseau, démarrez avec `--no-lan` ou désactivez-le dans la page Accès à distance.

## Modes de permission

| Mode | Comportement |
|---|---|
| Lecture seule | Lecture uniquement ; les modifications sont refusées, les autres commandes demandent confirmation |
| Demander | Demande avant chaque modification de fichier et chaque commande qui n’est pas en lecture seule |
| Auto | Modifie seul les fichiers de l’espace de travail ; demande avant les autres commandes |
| Accès complet | Ne demande pas (les commandes manifestement destructrices restent confirmées) |

Les demandes d’approbation apparaissent sur tous les appareils connectés ; n’importe lequel peut y répondre.

## Commandes, skills et instructions de projet

- Le fichier `AGENTS.md` à la racine de l’espace de travail (ou `CLAUDE.md` / `GEMINI.md`) est fourni au modèle comme instructions de projet ; les instructions globales vont dans `~/.super-codex/AGENTS.md`.
- Dans la zone de saisie, `@` mentionne un fichier et `/` appelle une commande ou une skill. Les commandes personnalisées se placent dans `.agents/commands/*.md`, `.claude/commands/*.md` ou `~/.super-codex/commands/` ; les skills dans `.agents/skills/<nom>/SKILL.md`, `.claude/skills/`, `~/.super-codex/skills/`, etc.
- Commandes intégrées (comme dans Codex) : `/new`, `/clear`, `/compact`, `/plan`, `/goal`, `/model`, `/permissions`, `/fast`, `/status` (configuration et jetons utilisés), `/diff`, `/init`, `/review`, `/recap` (résumé de la conversation), `/rename`, `/fork`, `/worktree` (continuer ou commencer une conversation dans un nouveau worktree), `/side` (une question à part dans une copie, sans détourner le travail principal), `/copy` (la dernière réponse), `/export` (en Markdown ; `/export copy` la copie), `/mention`, `/resume` (historique), `/delete`, `/pwd`, `/usage`, `/mcp`, `/import`, `/settings`.
- Saisissez `@` pour faire référence à une autre conversation : l’agent en lit les questions et les réponses (le moteur intégré via un outil `read_thread` valable pour tous les modèles ; les clients externes les reçoivent dans le message). Sélectionnez du texte d’une réponse pour y répondre ; `Ctrl+F` cherche dans la conversation ; ↑ dans une zone vide rappelle les messages précédents.

## Planifications

La page « Planifications » permet de créer des tâches programmées (toutes les N minutes, chaque jour, chaque semaine, une fois à une date donnée). Chaque déclenchement ouvre une nouvelle session dans l’espace de travail choisi et envoie l’invite enregistrée. Super Codex doit rester en fonctionnement.

## Application de bureau et rendu des polices

L’application de bureau est une fenêtre Electron sans bordure ; voir [desktop.md](desktop.md). L’interface n’utilise que les polices installées sur le système (aucune police web embarquée) et active par défaut le réglage Chromium nécessaire pour que MacType puisse rendre le texte ; vous pouvez aussi choisir vos propres polices dans « Réglages → Général ».

## Proxy réseau

Réglages → Général → **Proxy sortant** vaut « Système » par défaut : `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` sont suivies lorsqu’elles sont définies ; sinon (une application lancée depuis un raccourci du bureau ne reçoit pas les variables d’un terminal), c’est le proxy configuré dans le système d’exploitation qui est utilisé (proxy système de Windows, proxy réseau de macOS). Les requêtes du moteur intégré et les clients externes activés empruntent la même route, et la page des réglages affiche l’adresse utilisée. Le réglage système n’est pas interrogé à intervalles réguliers : il est relu chaque fois que quelque chose va partir (un message, un test de fournisseur) et que la dernière lecture date de plus d’une demi-minute ; une application inactive ne fait donc rien en arrière-plan. Chaque fournisseur peut toujours être réglé sur une connexion directe ou sur son propre proxy.

## Empreinte

Par défaut, Super Codex ne fait tourner que lui-même : la fenêtre de bureau (les quatre processus d’Electron) et un processus serveur. Les chiffres ci-dessous viennent d’une machine Windows 10 avec un écran 4K à 200 %, fenêtre ouverte et inactive sur une conversation (`npm run footprint` les mesure sur votre ordinateur) :

| État | Processus | Plage de travail | Mémoire privée |
|---|---|---|---|
| Avant, après un clic sur Actualiser dans « Connexion officielle » (tous les CLI restaient lancés) | 21 | 1864 Mo | 2090 Mo |
| Avant, juste après le démarrage (chaque démarrage lançait le CLI Codex) | 8 | 677 Mo | 397 Mo |
| Maintenant, fenêtre ouverte | 6 | environ 560 Mo | environ 311 Mo |
| Maintenant, une minute après la fermeture vers la zone de notification | 5 | environ 439 Mo | environ 266 Mo |

La première ligne est ce qui tournait réellement : un clic sur Actualiser, et les processus de Codex, Gemini CLI, Kimi Code, opencode et Qwen Code restaient pour de bon — environ 1,27 Go de plage de travail à eux seuls. Aucun n’est plus lancé par défaut.

Ce qui a été fait :

- **Aucun client externe n’est lancé par défaut**, et un client activé ne tourne que lorsqu’il sert (voir « Clients externes » plus haut).
- **Le serveur est construit à l’avance** en JavaScript (`server-dist`) au lieu de convertir deux cents fichiers TypeScript à chaque démarrage ; les paquets dont seuls certains ont besoin — le SDK Anthropic, la bibliothèque du protocole MCP, le dessin du code QR — sont chargés à leur première utilisation. Le processus serveur est passé d’environ 118 Mo à environ 73 Mo de mémoire privée.
- **La fenêtre est libérée dans la zone de notification** : avec « Fermer vers la zone de notification », une fenêtre masquée depuis une minute est abandonnée (le serveur continue, les téléphones restent connectés) puis recréée à la réouverture, avec vos brouillons et la session en cours.
- **Rien en arrière-plan au repos** : plus de programme lancé chaque minute pour interroger le proxy système, et aucune animation ne tourne dans une fenêtre inactive.

Le reste tient surtout à Electron / Chromium lui-même (processus de la fenêtre, graphique et réseau ; sur un écran 4K le processus graphique pèse à lui seul environ 100 Mo). Pour descendre plus bas, passez-vous de la fenêtre de bureau : lancez `npm start` et ouvrez <http://localhost:4680> dans un navigateur déjà ouvert — cela n’ajoute qu’un processus serveur.

## Données et sécurité

- Toutes les données se trouvent dans `~/.super-codex` (sessions, réglages, fournisseurs, relevés d’utilisation). Les clés API sont enregistrées en clair dans `providers.json`, sur cette machine.
- Il n’y a pas de bac à sable au niveau du système : les modes de permission interceptent et confirment au niveau du harnais. Réservez l’**Accès complet** aux tâches en lesquelles vous avez confiance.
- Tout accès non local exige un appairage ; chaque requête vérifie `Host` et `Origin` afin de bloquer le DNS rebinding et les requêtes intersites.
- Avec le point d’accès officiel d’Anthropic, les modèles Claude récents utilisent par défaut le repli côté serveur en cas de refus (`fallbacks`) ; cela se désactive dans les options avancées du fournisseur.

## Développement

```bash
npm run dev
```

Lance le serveur (redémarrage automatique) et le serveur de développement Vite.

Construire seulement le serveur (`server-dist`), ou voir ce que coûte l’application de bureau en ce moment (une fenêtre de bureau s’ouvre, la mesure est faite, puis elle se referme ; `--home <dossier>` utilise un dossier de données à part) :

```bash
npm run build:server
```

```bash
npm run footprint
```

```bash
npm test
```

```bash
npm run typecheck
```

Sans clé API, un fournisseur simulé permet d’essayer tout le parcours :

```bash
node scripts/mock-provider.ts --port 4999
```

Ajoutez ensuite un fournisseur pointant vers `http://127.0.0.1:4999/v1` (n’importe quelle clé).

Le point d’accès generateContent de Google et l’API de xAI valident le corps d’une requête avant sa clé : la forme des requêtes produites par le moteur intégré peut donc y être vérifiée sans compte (rien n’est généré ni facturé) :

```bash
node scripts/check-live-schema.ts
```

Le parcours sur téléphone (association, lecture de la conversation, envoi d’un message, arrêt) peut être rejoué automatiquement dans les moteurs de navigateur réellement utilisés par les téléphones — WebKit (tous les navigateurs d’un iPhone) et Gecko (Firefox pour Android) ; l’en-tête du script explique comment :

```bash
node scripts/phone-check.mjs --url http://<adresse locale de cet ordinateur>:4680 --code <code d’association> --engine webkit
```

Pour comprendre un problème de compatibilité avec un relais ou un CLI, les échanges bruts peuvent être écrits dans un fichier (les en-têtes de requête et les clés n’y figurent jamais) :

| Variable d’environnement | Ce qui est enregistré |
|---|---|
| `SUPER_CODEX_API_TRACE=<fichier>` | Les requêtes du moteur intégré vers les fournisseurs (URL et corps abrégé) et chaque événement de flux reçu |
| `SUPER_CODEX_RPC_TRACE=<fichier>` | Chaque message JSON-RPC échangé avec les clients externes (Codex et les CLI ACP) |
| `SUPER_CODEX_SERVER=sources` | Exécuter les sources TypeScript même si une construction existe (`built` fait l’inverse) |

## Limites connues

- L’utilisation directe du forfait ChatGPT suit l’aperçu de l’API Responses, avec la diffusion en continu et les outils locaux. ChatGPT définit l’accès et les limites du compte. [Limites de l’aperçu](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- Les clients externes dépendent du protocole de chaque CLI ; une mise à jour de ceux-ci peut demander une adaptation. Versions avec lesquelles ils ont réellement fonctionné : Codex 0.170, Claude Code 2.1, Kimi Code 2.7, opencode 2.2, Gemini CLI 0.70, Qwen Code 0.28.
- Gemini CLI refuse de passer dans ses modes d’approbation automatique dans un dossier auquel il ne fait pas confiance ; il continue alors de demander avant chaque étape, et en « Full access » / « Auto » Super Codex répond pour vous, avec le même résultat.
- Lorsqu’une conversation se poursuit avec un autre agent sans reprise native possible (entre fournisseurs différents, ou si la session d’origine a disparu), le nouveau modèle reçoit une transcription des tours précédents et non sa propre mémoire ; pour une très longue conversation, seule la partie la plus récente est conservée.
- Les serveurs MCP distants ne s’authentifient que par en-têtes de requête ; les parcours de connexion OAuth ne sont pas encore pris en charge.
- La dictée exige un contexte sécurisé (localhost ou HTTPS). La reconnaissance vocale du navigateur est utilisée quand elle existe ; là où elle manque (l’application de bureau, par exemple), l’enregistrement est transcrit par un fournisseur compatible OpenAI configuré (`/audio/transcriptions`), à choisir dans les réglages.
- L’outil Shell n’est pas un terminal interactif complet : l’entrée standard des commandes est fermée ; pour un programme de longue durée, demandez à l’agent de le lancer en arrière-plan.

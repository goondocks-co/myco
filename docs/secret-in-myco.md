# If a secret got into Myco

Myco masks secrets it can recognise before captured text leaves your machine, and the server masks them again. Some get through: see [what is masked and what is not](agents.md#secrets-in-captured-text). If one did, work through these steps in order.

## 1. Replace the secret at its source

Revoke or change it with the service that issued it, before anything else. Removing the text from Myco does not make the secret safe again: it may already have been read by a teammate, given to an agent or kept in a backup.

## 2. Delete the session

Open the session and choose **Delete session** from its menu. That removes its transcript, conversation, plans and attachments, and its entries in search. Only the server's owner and administrators can do this, so ask one of them if you are not. The spores learned from it stay, so continue with the next step.

Your coding agent keeps its own transcript on your machine. It is not Myco's file and Myco does not change it; remove it there yourself.

## 3. Erase each spore that holds it

Search Knowledge for a few words that stood near the secret, with **Status** set to **Any status**, because a replaced or retired spore keeps its text. Open each spore that repeats it and choose **Erase**. Only the server's owner and administrators can erase.

Erasing clears the spore's text, one line, context and tags for good, and removes it from search and from what Myco gives your agents. Its type, status, dates and what it replaced or was replaced by stay, with who erased it and when. An erase cannot be undone.

An erase reaches one spore. These can still hold the same text:

- **Spores merged from it or written to replace it.** Erase each one that repeats the text. The spore's page links to them.
- **The session it was learned from.** Step 2 removes that.
- **Records of Myco's own runs that read or wrote it.** They are removed when task records expire: 30 days by default, under **Settings › Advanced › How long things are kept**.

An administrator's agent can do the same with `myco_spores` and the operation `erase`. Its answer lists what it did not reach.

## 4. Know what stays

- **Backups and recovery copies** cannot be changed. They keep deleted and erased text until they age out, and restoring one made before the erase brings the text back. By default Myco keeps the 14 newest exports, the newest export from each of the 8 most recent weeks that have one, and the last two recovery copies. Exports age out when a new one is created. A pinned export never ages out: unpin it. Copies you downloaded are yours to delete.
- **Stored files on Cloudflare.** A deleted session's stored files are kept for at least 30 days before they are removed.
- **An archived project** keeps everything it held. A project cannot be deleted, only archived, so delete its sessions and erase its spores one by one.

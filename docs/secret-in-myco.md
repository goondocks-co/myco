# If a secret got into Myco

Myco masks secrets it can recognise before captured text leaves your machine, and the server masks them again. Some get through: see [what is masked and what is not](agents.md#secrets-in-captured-text). If one did, work through these steps in order.

## 1. Replace the secret at its source

Revoke or change it with the service that issued it, before anything else. Removing the text from Myco does not make the secret safe again: it may already have been read by a teammate, given to an agent or kept in a backup.

## 2. Delete the session

First note which spores were learned from the session: its page lists them, and deleting the session takes that list away. You need them in the next step. The secret may be in more than one session, so search for the others too.

Open the session and choose **Delete session** from its menu. That removes its transcript, conversation, plans and attachments, and its entries in search. You can do this for a session that is only yours. If somebody else may have a part in it, or it is somebody else's, only the server's owner and administrators can: ask one of them. The spores learned from it stay, so continue with the next step.

Your coding agent keeps its own transcript on your machine. It is not Myco's file and Myco does not change it; remove it there yourself.

## 3. Erase each spore that holds it

Open each spore you noted. Then search Knowledge for words the spore itself would use, with **Status** set to **Any status**, because a replaced or retired spore keeps its text. Search reads a spore's text and one line, not its context, so also look through the spores saved around that date and the ones a spore replaced or was replaced by. On each spore that repeats the secret, choose **Erase**. Only the server's owner and administrators can erase.

Erasing clears the spore's text, one line, context, tags, file path, properties and content hash for good. New searches and new prompts stop finding it at once; a page someone already has open can show it until they reload. Its entry for search by meaning is deleted in the background a little later. Erasing also clears the reasons in the spore's own history, and what a curation decision kept of its text: the spore as written, and why it was retired. A curation the spore took part in can no longer be undone.

The spore's id, type, author, source, creation date and what it replaced or was replaced by stay, with who erased it and when. A current spore is retired by the erase. An erased spore cannot be changed, replaced or restored, and an erase cannot be undone.

An erase reaches one spore. These can still hold the same text:

- **Spores merged from it or written to replace it**, including ones retired since. Erase each one that repeats the text. The spore's page links to the current ones.
- **The explanation of a curation decision it took part in, and the reasons recorded about other spores.** An erase does not change these, and they may quote the spore. Myco masks the secrets it recognises when it records them, but a secret that is a plain word can remain. Erase the spores that came from that decision too: that clears the reasons recorded about each of them. The decision's own explanation stays.
- **The session it was learned from**, and any other that repeats it. Step 2 removes each.
- **Records of Myco's own runs that read or wrote it**, and instructions and prompt answers already prepared with it. The records of a run that has ended and cannot be resumed can be cleaned up once they pass the limit for task records, 30 days by default, counted from when the run ended, or from when it started if no end was recorded, under **Settings › Advanced › How long things are kept**. The cleanup runs on a schedule, so allow some time after that.

An administrator's agent can do the same with `myco_spores` and the operation `erase`. Its answer lists what it did not reach, with the ids of the spores and the session it can name. A kind listed without ids can still hold the text.

## 4. Know what stays

- **Backups and recovery copies** cannot be changed. They keep deleted and erased text. Restoring one made before the erase can bring the text back: look for it again after a restore, and erase it again. A backup made after the erase can still hold the text if a session or a run's records did. Automatic recovery copies age out: by default Myco keeps the two latest completed ones, and one that is held or still in use stays longer. Backups you made and copies you downloaded are yours to delete.
- **Exports made with an earlier version** stay in the server's storage, and every full backup made since copies them. Myco no longer makes, lists or removes them. The person who runs the server can [remove an export made with an earlier version](recovery.md#remove-an-export-made-with-an-earlier-version); do that before making the next backup.
- **Stored files on Cloudflare.** The stored files of a deleted session, an expired run, an aged-out recovery copy or a removed export are kept for at least 30 days before they are removed.
- **An archived project** keeps everything it held. A project cannot be deleted, only archived, so delete its sessions and erase its spores one by one.

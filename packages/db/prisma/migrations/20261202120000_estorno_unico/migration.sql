-- Um lançamento se estorna uma vez só.
--
-- `reverseEntryInTx` lia o status sem trava e não relia depois de travar a conta: dois
-- estornos simultâneos do mesmo lançamento passavam os dois, e o saldo do tutor andava o
-- dobro. A releitura sob a trava fecha a corrida no código; o índice é o que a fecha no
-- banco, para qualquer caminho futuro que grave `reverses_entry_id`.
--
-- O índice parcial antigo (`idx_entries_reverses`) vira único. Antes de aplicar, conferir
-- que não há duplicado (a criação falharia):
--   SELECT reverses_entry_id, count(*) FROM ledger_entries
--    WHERE reverses_entry_id IS NOT NULL GROUP BY 1 HAVING count(*) > 1;

DROP INDEX IF EXISTS "idx_entries_reverses";

CREATE UNIQUE INDEX "idx_entries_reverses" ON "ledger_entries"("reverses_entry_id")
  WHERE "reverses_entry_id" IS NOT NULL;

# Mídia

Fornece uploads diretos e assinados para o Cloudinary. Cada arquivo usa a pasta
`atendeia/{tenantId}`; a API valida a assinatura da resposta do provedor antes de
registrar o ativo no banco e aplica novamente o filtro de tenant ao listar/remover.

## Exclusão imutável (candidata V3, 14/12/2026)

- O registro verifica a assinatura existente e consulta o provedor por public ID/versão/URL/tipo; `cloudinaryAssetId` vem do provedor, não do navegador.
- A fila copia a identidade imutável, preserva a transação, FK, lease, tombstone e bloqueios por tenant. Um bloqueio adicional serializa o asset ID globalmente.
- A única operação destrutiva usa `/asset/destroy` e exige confirmação posterior por ambos os IDs; não há fallback para public ID.
- Registros legados sem identidade imutável não serão excluídos automaticamente. Não há backfill cego; revisão individual necessária.
- A migração é aditiva e não foi aplicada. Frontend e backend devem ser liberados juntos; o upload assinado exige `overwrite=false`.
- O Admin API possui limites de requisições; medir capacidade e validar permissões antes de produção. A ausência de um ativo na API não é garantia de expiração de cache CDN ou backups.
- A integração completa real ainda exige autorização separada.

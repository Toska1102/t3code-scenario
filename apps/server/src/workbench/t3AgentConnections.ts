import { AgentConnections } from "@t3tools/workbench-core/agents/application/AgentConnections";
import type { AgentConnectionsGateway } from "@t3tools/workbench-core/agents/application/AgentConnectionsGateway";
import type { AgentConnectionsOptions } from "@t3tools/workbench-core/agents/application/AgentInstanceStore";

export const createT3AgentConnections = (
  options: AgentConnectionsOptions,
): AgentConnectionsGateway => {
  const service = new AgentConnections(options);
  let pending = Promise.resolve();
  const serialize =
    <Arguments extends unknown[], Result>(operation: (...args: Arguments) => Promise<Result>) =>
    (...args: Arguments): Promise<Result> => {
      const result = pending.then(() => operation(...args));
      pending = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    };
  return {
    getSnapshot: serialize(service.getSnapshot.bind(service)),
    saveInstance: serialize(service.saveInstance.bind(service)),
    setInstanceEnabled: serialize(service.setInstanceEnabled.bind(service)),
    setDefaultInstance: serialize(service.setDefaultInstance.bind(service)),
    checkConnection: serialize(service.checkConnection.bind(service)),
    addCustomModel: serialize(service.addCustomModel.bind(service)),
    setModelEnabled: serialize(service.setModelEnabled.bind(service)),
    setModelFavorite: serialize(service.setModelFavorite.bind(service)),
  };
};

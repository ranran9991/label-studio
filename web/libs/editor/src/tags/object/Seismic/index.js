import Registry from "../../../core/Registry";
import { SeismicModel } from "./model";
import { HtxSeismic } from "./view";

Registry.addTag("seismic", SeismicModel, HtxSeismic);
Registry.addObjectType(SeismicModel);

export { SeismicModel, HtxSeismic };

import { observer } from "mobx-react";
import { types } from "mobx-state-tree";

import Registry from "../../core/Registry";
import Types from "../../core/Types";
import { guidGenerator } from "../../core/Helpers";
import LabelMixin from "../../mixins/LabelMixin";
import SelectedModelMixin from "../../mixins/SelectedModel";
import ControlBase from "./Base";
import { HtxLabels, LabelsModel } from "./Labels/Labels";

/**
 * The `SeismicLabels` tag labels seismic data shown by the `Seismic` tag.
 *
 * Select a label, then:
 *  - **pick**: click a trace to place an arrival pick (drag to adjust),
 *  - **horizon**: drag across traces to pick one time per trace; drag over a selected horizon to correct it,
 *    `Alt`+drag to erase picks,
 *  - **box**: drag to outline a trace range and time window.
 *
 * @example
 * <View>
 *   <Seismic name="seismic" value="$seismic" />
 *   <SeismicLabels name="fb" toName="seismic" tool="horizon">
 *     <Label value="First break" background="#f5222d" />
 *   </SeismicLabels>
 * </View>
 * @name SeismicLabels
 * @regions SeismicRegion
 * @meta_title Seismic Labels Tag for SEG-Y Waveform Labeling
 * @meta_description Pick arrivals, horizons and event windows on seismic data.
 * @param {string} name                       - Name of the element
 * @param {string} toName                     - Name of the Seismic element to label
 * @param {pick|horizon|box|any} [tool=any]   - Drawing tool used by labels of this group (`any` = choose in toolbar)
 * @param {single|multiple=} [choice=single]  - Configure whether you can select one or multiple labels
 * @param {number} [maxUsages]                - Maximum number of times a label can be used per task
 * @param {boolean} [showInline=true]         - Show labels in the same visual line
 */
const TagAttrs = types.model({
  toname: types.maybeNull(types.string),
  tool: types.optional(types.enumeration(["pick", "horizon", "box", "any"]), "any"),
});

const ModelAttrs = types.model("SeismicLabelsModelAttrs", {
  pid: types.optional(types.string, guidGenerator),
  type: "seismiclabels",
  children: Types.unionArray(["labels", "label", "choice"]),
});

const Model = LabelMixin.props({ _type: "seismiclabels" }).views((self) => ({
  get shouldBeUnselected() {
    return self.choice === "single";
  },
}));

const SeismicLabelsModel = types.compose(
  "SeismicLabelsModel",
  ControlBase,
  LabelsModel,
  ModelAttrs,
  TagAttrs,
  Model,
  SelectedModelMixin.props({ _child: "LabelModel" }),
);

const HtxSeismicLabels = observer(({ item }) => {
  return <HtxLabels item={item} />;
});

Registry.addTag("seismiclabels", SeismicLabelsModel, HtxSeismicLabels);

export { HtxSeismicLabels, SeismicLabelsModel };

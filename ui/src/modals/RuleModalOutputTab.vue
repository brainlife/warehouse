<template>
    <b-container class="mt-3">
        <b-form-group label="Process" horizontal>
            <b-form-input v-model="instanceTagModel" type="text" placeholder="(Default process)"></b-form-input>
            <small class="text-muted">Tasks of rules with the same name here go to the same process for each subject/session.
                Leave it blank to use the default process. Use it to split a long pipeline into several processes, for example one per branch.
                Changing it only affects tasks submitted afterwards.</small>
        </b-form-group>

        <p class="text-muted">For each subject found, the rule handler will submit the App if the following output is <b>not yet generated</b></p>
        <b-card v-for="output in ruleApp.outputs" :key="output._id">
            <div slot="header">
                <small class="text-muted" style="float: right">{{output.id}}</small>
                <DataTypeTag :datatype="output.datatype" :tags="output.datatype_tags"/>
                <p v-if="output.desc" style="margin-bottom: 0px;"><small>{{output.desc}}</small></p>
            </div>
            <RuleModalOutputTabCardBody
                :project="project"
                :output="output" 
                :archive="archive[output.id]" 
                :output-tags="outputTags[output.id]"
                @update:output-tags="tags => outputTags[output.id] = tags"
            />
        </b-card>
    </b-container>
</template>

<script>
export default {
    components: {
        DataTypeTag: () => import('@/components/datatypetag'),
        RuleModalOutputTabCardBody: () => import('@/modals/RuleModalOutputTabCardBody'),
    },
    props: {
        project: String,
        ruleApp: Object,
        archive: Object,
        outputTags: Object,
        instanceTag: String,
    },
    emits: [
        'update:instance-tag',
    ],
    computed: {
        instanceTagModel: {
            get() { return this.instanceTag },
            set(val) { this.$emit('update:instance-tag', val) }
        },
    },
}
</script>

<style></style>